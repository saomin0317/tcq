/**
 * TCQ — Hardened End-to-End Encrypted Web/PWA Client (v2)
 * Strictly adheres to docs/PROTOCOL.md and imports crypto primitives from ./crypto.mjs.
 */

import { countEvent, utmQuery } from "./stats.mjs";
import { VOICE_MAX_MS, attachHoldToTalk, formatVoiceTime, requestMicrophone, voiceSupported } from "./voice.mjs";
import {
  GROUP_KINDS, GROUP_MAX_MEMBERS, GROUP_NAME_MAX, GROUP_PASS_RENEW_MS, GROUP_PASS_TTL_MS, GROUP_RESEND_WINDOW_MS, GROUP_TEXT_MAX,
  MAX_GROUPS, MAX_PENDING_GROUP_INVITES, activeCount, applyOwnerState, cleanGroup, cleanGroupName, cleanPasses, cleanRoster,
  currentMembers, groupDelivery, holdMessage, isGroupId, isGroupIdOf, isGroupSendFailed, membersIn, mergeGroup, mergePasses, rosterFor, rosterRev,
  takeReadyMessages
} from "./groups.mjs";
import { BURN_FALLBACK_TEXT, burnSeconds, burnToAsh, isBurnDue, isBurnImage, isLiveBurn, withoutBurn } from "./burn.mjs";
import {
  generateIdentityBundle,
  importNonExtractableIdentity,
  openX25519FromDisk,
  sealX25519ForDisk,
  setKeepX25519Material,
  isCryptoKey,
  classifyPeerId,
  deriveGuestIdFromSignPub,
  verifyRotationChain,
  pruneRetiredEncKeys,
  solvePow,
  signText,
  sealEnvelope,
  openEnvelope,
  checkBackupPassword,
  encryptRescueVault,
  decryptRescueVault,
  toBase64Url,
  fromBase64Url,
  randomId
} from "./crypto.mjs";

import {
  isMuted,
  toggleMuted,
  unlockAudio,
  playOnlineChime,
  playKnockChime,
  playNoteTick
} from "./audio.mjs";

import {
  MIN_SYNC_PASSPHRASE_LEN,
  deriveNonExtractableSyncKey,
  encryptDriveSyncSnapshot,
  decryptDriveSyncSnapshotWithKey,
  unlockDriveSyncSnapshotWithPassphrase,
  getCachedDriveAccessToken,
  clearCachedDriveAccessToken,
  getStoredCustomClientId,
  setStoredCustomClientId,
  authorizeGoogleDrivePopup,
  canReadHiddenDriveFiles,
  driveFolderUrl,
  findDriveBackup,
  listDriveVaults,
  downloadDriveJson,
  isDriveFileGone,
  saveDriveFile,
  deleteDriveFile,
  copyHiddenBackup,
  deleteHiddenBackup
} from "./gdrive-sync.mjs";

import {
  LINK_TTL_MS,
  parseLinkText,
  generateLinkKeyPair,
  linkRoomId,
  deriveLinkKeys,
  randomLinkCode,
  linkMac,
  verifyLinkMac,
  encryptLinkPayload,
  decryptLinkChunk,
  joinLinkChunks
} from "./device-link.mjs";
import { qrSvg } from "./qr.mjs";

/* ==========================================================================
   Constants & Metadata
   ========================================================================== */

const DB_NAME = "tcq-local-vault";
const DB_STORE = "kv";
const DB_KEY_CITIZEN = "citizen_state_v1";
const DB_KEY_GDRIVE_PREFIX = "gdrive_sync_cfg_v1:";
const LEGACY_LS_FALLBACK_KEY = "tcq_citizen_state_fallback_v1";
const SS_GUEST_KEY = "tcq_guest_session_v1";
const LS_THEME_KEY = "tcq_theme";
const LS_DEVICE_ID_PREFIX = "tcq_device_id_v1:";
const SYNC_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // 兩台裝置互補最近 14 天的對話
const SYNC_MAX_IDS = 3000;
const SYNC_FILE_B64_LIMIT = 700000;               // 超過單一中繼封包上限的附件只同步檔名
const LS_ACCENT_KEY = "tcq_custom_accent";
const SYNC_CHANNEL_NAME = "tcq_state_sync_v1";
const TAB_ID = randomId(8);
const syncChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel(SYNC_CHANNEL_NAME) : null;

/* 嵌入模式：/embed/<門牌>，放在合作網站的 iframe 裡當客服視窗。
   只用獨立的訪客身分，不讀取也不寫入這台裝置上的正式門牌。 */
const EMBED_UIN = window.location.pathname.match(/^\/embed\/(\d{1,9})$/)?.[1] || null;
const EMBED_GUEST_KEY = "tcq_embed_guest_v1";
const EMBED_REPLY_TIMEOUT_MS = 75 * 1000;
const EMBED_LANGS = ["zh", "en", "ja"];
const EMBED_UI = {
  zh: { html: "zh-Hant", send: "送出", human: "找真人", confirm: "確定轉真人?", humanText: "找真人", close: "關閉", typing: "正在輸入", unsent: "未送達", failed: "訊息送出失敗,請再試一次。" },
  en: { html: "en", send: "Send", human: "Human", confirm: "Connect me?", humanText: "Talk to a person", close: "Close", typing: "is typing", unsent: "Not delivered", failed: "Couldn't send. Please try again." },
  ja: { html: "ja", send: "送信", human: "担当者へ", confirm: "接続しますか?", humanText: "担当者につなぐ", close: "閉じる", typing: "が入力中", unsent: "未送信", failed: "送信できませんでした。もう一度お試しください。" }
};
const EMBED_CONFIG = {
  "101": {
    zh: {
      name: "薩摩客服小愛",
      placeholder: "問薩摩的事...",
      greeting: "Hi 👋 我是小愛,薩摩家的 AI 客服。想問什麼直接打,不用先留資料。",
      chips: ["你們做什麼?", "LINE AI 客服多少錢?", "做一個網站要多久?", "怎麼開始合作?"]
    },
    en: {
      name: "Xiao Ai",
      placeholder: "Ask about Satsuma...",
      greeting: "Hi 👋 I'm Xiao Ai, Satsuma Creative's AI assistant. Ask anything — no sign-up needed.",
      chips: ["What do you do?", "Do you build LINE chatbots?", "How long does a website take?", "How do we get started?"]
    },
    ja: {
      name: "薩摩の小愛",
      placeholder: "ご質問をどうぞ...",
      greeting: "こんにちは、薩摩創意の AI アシスタント「小愛」です。ご質問をそのまま入力してください。お名前やご連絡先は後からで大丈夫です。",
      chips: ["どんな会社ですか?", "LINEのAIチャットボットは作れますか?", "ホームページ制作の期間は?", "日本の代理店向けの開発はありますか?"],
      partnerChips: ["どんな開発をお願いできますか?", "費用と納期は?", "契約と支払いの流れは?", "日本語で相談できますか?"]
    }
  }
}[EMBED_UIN] || null;
const EMBED_QUERY = new URLSearchParams(EMBED_UIN ? window.location.search : "");
let embedLang = EMBED_LANGS.includes(EMBED_QUERY.get("lang")) ? EMBED_QUERY.get("lang") : "zh";
let embedLink = null; // 外層網站原本的訪客編號，交給客服端接續同一位訪客
const embedUi = () => EMBED_UI[embedLang];
const embedText = () => EMBED_CONFIG?.[embedLang] || null;

const LEGACY_UIN_MAP = {
  "80001": "100",
  "10001": "101",
  "10002": "102"
};

const DEFAULT_THEME_ID = "mist";
const THEME_CATALOG = [
  { id: "mist", name: "冰川淺藍", sub: "淺色霧藍 · 預設", bg: "#edf2f7", accent: "#2563a8", meta: "#f9fbfd" },
  { id: "latte", name: "晨霧紙白", sub: "淺色米紙 · 溫潤", bg: "#f4f1ea", accent: "#8f6840", meta: "#fbfaf6" },
  { id: "neo", name: "曜石琥珀", sub: "深色暖黑 · 沉穩", bg: "#121417", accent: "#c8a856", meta: "#0b0c0e" },
  { id: "ocean", name: "深海霧藍", sub: "深色岩藍 · 清透", bg: "#111a27", accent: "#6cb6ff", meta: "#0c121b" },
  { id: "forest", name: "松針夜森", sub: "深色墨綠 · 護眼", bg: "#101c17", accent: "#63c191", meta: "#0b1310" },
  { id: "plum", name: "夜櫻可可", sub: "深色暖褐 · 柔和", bg: "#1b141a", accent: "#e08e84", meta: "#130e12" },
  { id: "retro", name: "1999 經典", sub: "千禧斜角立體視窗", bg: "#d4d0c8", accent: "#1b2f5b", meta: "#1b2f5b" }
];

const ACCENT_PRESETS = [
  { name: "琥珀金", hex: "#c8a856" },
  { name: "冰川藍", hex: "#6cb6ff" },
  { name: "松針綠", hex: "#63c191" },
  { name: "玫瑰銅", hex: "#e08e84" },
  { name: "電報青", hex: "#39b8b0" },
  { name: "暖珊瑚", hex: "#e07a5f" },
  { name: "海灣藍", hex: "#2563a8" },
  { name: "古銅棕", hex: "#8f6840" }
];

const RELAY_FILE_LIMIT = 512 * 1024;      // 512 KB over sealed relay (larger photos auto-compress locally)
const P2P_FILE_LIMIT = 25 * 1024 * 1024;  // 25 MB over chunked WebRTC DataChannel
const P2P_CHUNK_CHARS = 48 * 1024;        // 48 KB per SCTP DataChannel frame (safe across Safari/Chrome/Firefox)
const P2P_MAX_BUFFERED = 512 * 1024;      // 512 KB SCTP backpressure high-water mark
const CLOUD_SYNC_INLINE_FILE_LIMIT = 3 * 1024 * 1024; // 3 MB max inline file size inside cloud JSON snapshot
const MAX_OTHER_CITIZEN_CONTACTS = 200;   // Independent cap for unknown Citizens in "other" tier
const MAX_GUEST_CONTACTS = 60;            // Independent cap for temporary Guests in "other" tier (unread-safe archiving)
const MAX_ARCHIVED_GUESTS = 100;          // Recoverable archived guests drawer cap
const MAX_NEW_GUESTS_PER_MINUTE = 15;     // Burst flood guard for brand-new guests per 60s
const MAX_SEEN_PACKETS = 2000;            // Replay deduplication LRU cap
const NON_STREAMING_KINDS = new Set([
  "note",
  "knock",
  "invite-gift",
  "file",
  "contact-hello",
  "contact-ack",
  "key-rotated",
  "workspace-state",
  "workspace-msg"
]);

const TIER_ORDER = ["close", "work", "bot", "other"];
const TIER_LABELS = {
  close: "摯友",
  work: "工作",
  bot: "AI 夥伴",
  other: "臨時 / 待確認"
};

const STATUS_LABELS = {
  online: "上線",
  away: "離開",
  dnd: "忙碌",
  chat: "想聊天",
  invisible: "隱身",
  "vip-online": "只對摯友亮燈",
  offline: "離線"
};

const ONLINE_STATUSES = new Set(["online", "away", "dnd", "chat", "vip-online"]);

const STUN_CONFIG = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
};

/* ==========================================================================
   Application State
   ========================================================================== */

let state = createEmptyState();
let currentNav = "chat";           // "chat" | "plaza"
let activePeerUin = null;
let mobileStageOpen = false;

let ws = null;
let wsConnected = false;
let wsAuthed = false;
let wsReconnectTimer = null;
let wsReconnectAttempt = 0;
let wsPingTimer = null;
let wsIntentionalClose = false;
let hasReceivedInitialPresence = false;
let ownDeviceCount = 0;            // 伺服器回報此門牌目前登記的裝置數
let lastCatchUpAt = 0;
let deviceLinkRotating = false;
let linkSession = null;            // 進行中的掃碼配對；關閉或切換抽屜時中斷
const readSyncTimers = new Map();  // peerUin -> timer

const presenceMap = new Map();     // uin -> { status, statusText, vipDirect }
const unreadMap = new Map();       // uin -> number
const liveTypingEnabled = new Map(); // uin -> boolean
const peerTypingMap = new Map();   // uin -> { preview, active, timer }
const p2pPeers = new Map();        // uin -> { pc, dc, state, iceQueue }
const pendingRelayReqs = new Map(); // reqId -> { peerUin, msgId }
const pendingContactHellos = new Set(); // uin set waiting for wsAuthed to send contact-hello
const seenPacketKeys = new Set();  // FIFO LRU of `${from}:${id}` for replay protection
const composerDrafts = new Map();  // uin -> draft string per conversation
const removedInThisTab = new Set(); // uin set explicitly removed/blocked/evicted in this tab (prevents multi-tab resurrection)
const unblockedInThisTab = new Set(); // uin set explicitly unblocked in this tab
const archivedGuestMutatedUins = new Set(); // uin set explicitly restored/deleted from archivedGuests in this tab
const recentNewGuestTimestamps = []; // Sliding 60s window for brand-new guest burst flood guard
const keyRotatedReplyCooldown = new Map(); // peerUin -> lastSentTs (prevents reply storm on burst of old-encPub messages)
const peerVipPasses = new Map();   // peerUin -> { exp, sig } capability pass granted by invisible Close Friend
const vipRefreshCooldown = new Map(); // peerUin -> lastSentTs
const fileBlobUrlCache = new Map(); // msgId -> objectURL (prevents iOS Safari data: URL truncation on large photos/files)
const pendingWorkspaceOffers = new Map(); // peerUin -> { workspaceName } (untrusted offer waiting explicit user opt-in, never writes history!)
let lastWsRateLimitMsg = "";
let shouldBroadcastKeyRotated = false;
let persistQueue = Promise.resolve();
let lastGuestEvictToastAt = 0;
let lastGuestBurstToastAt = 0;
let lastTypingSentAt = 0;
let typingStopTimer = null;
let removeConfirmArmedFor = null;
let removeConfirmTimer = null;
let blockConfirmArmedFor = null;
let blockConfirmTimer = null;
let ephemeralBackupJwks = null;    // Held in memory ONLY during post-register backup drawer
let turnstileScriptPromise = null;
let gdriveCfg = null;
let gdrivePushDebounceTimer = null;
let gdriveSyncInFlight = false;
let gdriveLastVisibilityPullAt = 0;
let heroUinCheckSeq = 0;
let regTurnstileWidgetId = null;
let regTurnstileToken = "";
let plazaCache = { bots: [], seekers: [] };
let serverInfo = null;

function createEmptyState() {
  return {
    version: 2,
    identity: null, // Citizen: { id, isGuest: false, signPub, encPub, signPrivKey, encPrivKey, prevEncKeys?, pendingRotation? } | Guest: { id, isGuest: true, targetUin, signPub, encPub, signPrivJwk, encPrivJwk }
    profile: {
      nick: "",
      publicProfile: null,
      isBot: false
    },
    presence: {
      status: "online",
      statusText: "",
      plazaVisible: false,
      plazaNick: "",
      plazaTags: []
    },
    collapsedTiers: {},
    blockedUins: {}, // uin -> { uin, nick, blockedAt }
    contacts: {}, // uin -> { uin, nick, signPub, encPub, isBot, isGuest, tier, publicProfile, addedAt, unread? }
    archivedGuests: [], // [{ contact, messages, archivedAt }] (max 100, recoverable)
    invites: [],  // [{ code, used, giftedTo, createdAt }]
    inviteClaimEligibleAt: null,
    backup: { neededAt: 0, doneAt: 0 }, // 有新鑰匙還沒備份時 neededAt > doneAt
    workspaces: {}, // hubUin -> { workspaceName, role, activeChannel, channels, members }
    groups: {},     // grp:<id> -> 見 groups.mjs
    groupPeers: {}, // uin -> { uin, signPub, encPub, nick } 群友的公鑰，不等於加好友
    chats: {}     // uin 或 grp:<id> -> Message[]
  };
}

/* ==========================================================================
   DOM References
   ========================================================================== */

const $ = (id) => document.getElementById(id);

const dom = {
  html: document.documentElement,
  topbar: $("topbar"),
  themeSelect: $("theme-select"),
  btnThemeCustomizer: $("btn-theme-customizer"),
  themeCurrentLabel: $("theme-current-label"),
  btnAudioToggle: $("btn-audio-toggle"),
  icoAudioOn: $("ico-audio-on"),
  icoAudioOff: $("ico-audio-off"),
  audioToggleLabel: $("audio-toggle-label"),
  brandHomeLink: $("brand-home-link"),
  gateNav: $("gate-nav"),
  primaryNav: $("primary-nav"),
  wsPill: $("ws-pill"),
  wsLamp: $("ws-lamp"),
  wsLabel: $("ws-label"),
  btnInvitesTop: $("btn-invites-top"),
  topInviteCount: $("top-invite-count"),
  btnVaultTop: $("btn-vault-top"),
  guestBanner: $("guest-banner"),
  guestBannerText: $("guest-banner-text"),
  btnGuestUpgrade: $("btn-guest-upgrade"),
  btnGuestExit: $("btn-guest-exit"),

  // Gate / Homepage
  gateView: $("gate-view"),
  gateGlobalFeedback: $("gate-global-feedback"),
  heroUin: $("hero-uin"),
  heroUinState: $("hero-uin-state"),
  btnHeroGo: $("btn-hero-go"),
  btnHeroReroll: $("btn-hero-reroll"),
  btnHeroChat100: $("btn-hero-chat-100"),
  claimWinTitle: $("claim-win-title"),
  backupBanner: $("backup-banner"),
  backupBannerText: $("backup-banner-text"),
  btnBackupNow: $("btn-backup-now"),
  inAppNotice: $("inapp-notice"),
  btnInAppOpen: $("btn-inapp-open"),
  btnInAppCopy: $("btn-inapp-copy"),
  iosTabNotice: $("ios-tab-notice"),
  btnToggleLinkField: $("btn-toggle-link-field"),
  linkField: $("link-restore-field"),
  gatePanel: $("gate-panel"),
  gatePanelBackdrop: $("gate-panel-backdrop"),
  btnGatePanelClose: $("btn-gate-panel-close"),
  btnToggleInviteField: $("btn-toggle-invite-field"),
  regInviteFold: $("reg-invite-fold"),
  btnFooterPrivacy: $("btn-footer-privacy"),
  btnFooterTerms: $("btn-footer-terms"),
  bootstrapBox: $("bootstrap-box"),
  btnRunBootstrap: $("btn-run-bootstrap"),
  genesisList: $("genesis-list"),
  formRegister: $("form-register"),
  regUin: $("reg-uin"),
  btnRandomUin: $("btn-random-uin"),
  regUinHint: $("reg-uin-hint"),
  regInviteLabel: $("reg-invite-label"),
  regInvite: $("reg-invite"),
  turnstileContainer: $("turnstile-container"),
  regNick: $("reg-nick"),
  regFeedback: $("reg-feedback"),
  btnSubmitRegister: $("btn-submit-register"),
  formRestore: $("form-restore"),
  restoreFile: $("restore-file"),
  restorePassphrase: $("restore-passphrase"),
  restoreFeedback: $("restore-feedback"),
  btnSubmitRestore: $("btn-submit-restore"),
  formLinkRestore: $("form-link-restore"),
  linkRestoreInput: $("link-restore-input"),
  linkRestoreFeedback: $("link-restore-feedback"),
  formGdriveRestore: $("form-gdrive-restore"),
  gdriveRestorePass: $("gdrive-restore-pass"),
  gdriveRestoreClientIdWrap: $("gdrive-restore-clientid-wrap"),
  gdriveRestoreClientId: $("gdrive-restore-clientid"),
  gdriveRestoreFeedback: $("gdrive-restore-feedback"),
  btnSubmitGdriveRestore: $("btn-submit-gdrive-restore"),

  // Workspace
  workspace: $("workspace"),
  selfUinBadge: $("self-uin-badge"),
  btnCopyMyLink: $("btn-copy-my-link"),
  selfNickInput: $("self-nick-input"),
  btnSaveNick: $("btn-save-nick"),
  selfStatusRow: $("self-status-row"),
  selfStatusLamp: $("self-status-lamp"),
  selfStatusSelect: $("self-status-select"),
  selfStatusText: $("self-status-text"),
  vipInvisibleHint: $("vip-invisible-hint"),
  addContactBar: $("add-contact-bar"),
  formAddContact: $("form-add-contact"),
  addUinInput: $("add-uin-input"),
  addTierSelect: $("add-tier-select"),
  addContactFeedback: $("add-contact-feedback"),
  rosterDrawers: $("roster-drawers"),
  btnRosterVault: $("btn-roster-vault"),
  btnRosterInvites: $("btn-roster-invites"),

  // Stage
  emptyStage: $("empty-stage"),
  btnEmptyOpenPlaza: $("btn-empty-open-plaza"),
  btnEmptyBackup: $("btn-empty-backup"),
  chatView: $("chat-view"),
  chatHeader: $("chat-header"),
  btnMobileBack: $("btn-mobile-back"),
  chatPeerLamp: $("chat-peer-lamp"),
  chatPeerName: $("chat-peer-name"),
  chatPeerUin: $("chat-peer-uin"),
  chatTransportBadge: $("chat-transport-badge"),
  chatPeerStatusText: $("chat-peer-status-text"),
  btnLiveTypingToggle: $("btn-live-typing-toggle"),
  chatTierSelect: $("chat-tier-select"),
  btnGroupInfo: $("btn-group-info"),
  btnGiftInvite: $("btn-gift-invite"),
  btnBlockContact: $("btn-block-contact"),
  btnRemoveContact: $("btn-remove-contact"),
  chatTimeline: $("chat-timeline"),
  liveTypingBar: $("live-typing-bar"),
  liveTypingLabel: $("live-typing-label"),
  liveTypingText: $("live-typing-text"),
  composerFeedback: $("composer-feedback"),
  fileAttachInput: $("file-attach-input"),
  btnAttachFile: $("btn-attach-file"),
  composerInput: $("composer-input"),
  btnBurn: $("btn-burn"),
  composerNote: $("composer-note"),
  btnSendNote: $("btn-send-note"),
  btnVoiceMode: $("btn-voice-mode"),
  btnHoldToTalk: $("btn-hold-to-talk"),
  composerRow: document.querySelector(".composer-row"),
  btnSendKnock: $("btn-send-knock"),
  composerLimitHint: $("composer-limit-hint"),

  // Plaza
  plazaView: $("plaza-view"),
  plazaCitizenControls: $("plaza-citizen-controls"),
  btnRefreshPlaza: $("btn-refresh-plaza"),
  btnPlazaAntennaToggle: $("btn-plaza-antenna-toggle"),
  plazaNickInput: $("plaza-nick-input"),
  plazaTagsInput: $("plaza-tags-input"),
  btnSaveAntenna: $("btn-save-antenna"),
  profileNickInput: $("profile-nick-input"),
  profileBioInput: $("profile-bio-input"),
  profileTagsInput: $("profile-tags-input"),
  profileFeedback: $("profile-feedback"),
  btnPublishProfile: $("btn-publish-profile"),
  btnClearProfile: $("btn-clear-profile"),
  channelTabs: $("channel-tabs"),
  channelAbout: $("channel-about"),
  channelFeed: $("channel-feed"),
  btnChannelMore: $("btn-channel-more"),
  plazaBotsCount: $("plaza-bots-count"),
  plazaBotsGrid: $("plaza-bots-grid"),
  plazaSeekersCount: $("plaza-seekers-count"),
  plazaSeekersGrid: $("plaza-seekers-grid"),

  // Drawer & Toasts
  drawerBackdrop: $("drawer-backdrop"),
  drawerPanel: $("drawer-panel"),
  drawerTitle: $("drawer-title"),
  drawerBody: $("drawer-body"),
  btnDrawerClose: $("btn-drawer-close"),
  toastStack: $("toast-stack")
};

/* ==========================================================================
   Local Storage (IndexedDB Only + Multi-Tab BroadcastChannel Sync)
   ========================================================================== */

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGetRaw(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readonly");
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function dbSetRaw(key, val) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.objectStore(DB_STORE).put(val, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* --------------------------------------------------------------------------
   Safari 讀不回含 X25519 金鑰的資料（整筆變 null），重新載入就像沒登入過。
   啟動時實測一次；受影響的瀏覽器存檔前把這把私鑰換成密文，讀檔後再換回來。
   -------------------------------------------------------------------------- */
const DB_KEY_DISK_WRAP = "disk_wrap_key_v1";
const DB_KEY_X25519_PROBE = "x25519_probe";
const SEALED_MARK = "__tcqSealedX25519";
const sealedBlobCache = new WeakMap();
let x25519DiskWrapNeeded = null;
let diskWrapKeyPromise = null;

function isX25519Private(v) {
  return isCryptoKey(v) && v.type === "private" && v.algorithm?.name === "X25519";
}

function needsX25519DiskWrap() {
  if (!x25519DiskWrapNeeded) {
    x25519DiskWrapNeeded = (async () => {
      let broken = false;
      try {
        const kp = await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
        await dbSetRaw(DB_KEY_X25519_PROBE, { k: kp.privateKey });
        const back = await dbGetRaw(DB_KEY_X25519_PROBE);
        broken = !isCryptoKey(back?.k);
        await dbSetRaw(DB_KEY_X25519_PROBE, null);
      } catch {
        broken = false; // 資料庫本身打不開時，維持原本的存法
      }
      setKeepX25519Material(broken);
      return broken;
    })();
  }
  return x25519DiskWrapNeeded;
}

/** 本機專用、匯不出去的 AES 金鑰；兩個分頁同時建立時以先寫進去的那把為準 */
function getDiskWrapKey() {
  if (!diskWrapKeyPromise) {
    diskWrapKeyPromise = (async () => {
      const fresh = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, "readwrite");
        const store = tx.objectStore(DB_STORE);
        let chosen = fresh;
        const req = store.get(DB_KEY_DISK_WRAP);
        req.onsuccess = () => {
          if (isCryptoKey(req.result)) chosen = req.result;
          else store.put(fresh, DB_KEY_DISK_WRAP);
        };
        tx.oncomplete = () => resolve(chosen);
        tx.onerror = () => reject(tx.error);
      });
    })();
    diskWrapKeyPromise.catch(() => {
      diskWrapKeyPromise = null;
    });
  }
  return diskWrapKeyPromise;
}

async function mapIdentityKeys(node, fn, depth = 0) {
  if (!node || typeof node !== "object" || depth > 6 || isCryptoKey(node) || ArrayBuffer.isView(node) || node instanceof ArrayBuffer) return node;
  if (Array.isArray(node)) return Promise.all(node.map((item) => mapIdentityKeys(item, fn, depth + 1)));
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    const swapped = await fn(v);
    out[k] = swapped !== undefined ? swapped : await mapIdentityKeys(v, fn, depth + 1);
  }
  return out;
}

async function packCitizenForDisk(val) {
  if (!val?.identity || val.identity.isGuest || !(await needsX25519DiskWrap())) return val;
  const aes = await getDiskWrapKey();
  const identity = await mapIdentityKeys(val.identity, async (v) => {
    if (!isX25519Private(v)) return undefined;
    let blob = sealedBlobCache.get(v);
    if (!blob) {
      blob = await sealX25519ForDisk(v, aes);
      if (!blob) throw new Error("這把金鑰沒辦法存到這個瀏覽器");
      sealedBlobCache.set(v, blob);
    }
    return { [SEALED_MARK]: blob };
  });
  return { ...val, identity };
}

async function unpackCitizenFromDisk(val) {
  if (!val?.identity) return val;
  let aes = null;
  const identity = await mapIdentityKeys(val.identity, async (v) => {
    const blob = v && typeof v === "object" ? v[SEALED_MARK] : null;
    if (!blob) return undefined;
    aes = aes || (await getDiskWrapKey());
    const key = await openX25519FromDisk(blob, aes);
    sealedBlobCache.set(key, blob);
    return key;
  });
  return { ...val, identity };
}

/** 讀不到會丟例外（啟動時要分得出「沒有資料」和「讀取失敗」） */
async function dbGetStrict(key) {
  const val = await dbGetRaw(key);
  return key === DB_KEY_CITIZEN ? unpackCitizenFromDisk(val) : val;
}

async function dbGet(key) {
  try {
    return await dbGetStrict(key);
  } catch {
    return null;
  }
}

async function dbSet(key, val) {
  await dbSetRaw(key, key === DB_KEY_CITIZEN ? await packCitizenForDisk(val) : val);
}

async function dbDelete(key) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, "readwrite");
      tx.objectStore(DB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore
  }
  try {
    localStorage.removeItem(LEGACY_LS_FALLBACK_KEY);
  } catch {
    // Ignore
  }
}

function getSigningKey(identity) {
  return identity?.signPrivKey || identity?.signPrivJwk || null;
}

async function upgradeIdentityToNonExtractable(identity) {
  if (!identity || identity.isGuest) return false;
  if (isCryptoKey(identity.signPrivKey) && isCryptoKey(identity.encPrivKey)) {
    let scrubbed = false;
    if ("signPrivJwk" in identity) {
      delete identity.signPrivJwk;
      scrubbed = true;
    }
    if ("encPrivJwk" in identity) {
      delete identity.encPrivJwk;
      scrubbed = true;
    }
    return scrubbed;
  }
  if (identity.signPrivJwk && identity.encPrivJwk) {
    const { signPrivKey, encPrivKey } = await importNonExtractableIdentity(
      identity.signPrivJwk,
      identity.encPrivJwk
    );
    identity.signPrivKey = signPrivKey;
    identity.encPrivKey = encPrivKey;
    delete identity.signPrivJwk;
    delete identity.encPrivJwk;
    return true;
  }
  return false;
}

function runVaultWriteExclusive(fn) {
  if (typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function") {
    return navigator.locks.request("tcq-vault-write", fn);
  }
  const next = persistQueue.then(fn, fn);
  persistQueue = next.catch(() => {});
  return next;
}

function mergeDiskIntoCurrentState(disk) {
  if (!disk || !disk.identity || disk.identity.isGuest) return;
  if (!state.identity || disk.identity.id !== state.identity.id) return;

  state.backup = {
    neededAt: Math.max(Number(state.backup?.neededAt || 0), Number(disk.backup?.neededAt || 0)),
    doneAt: Math.max(Number(state.backup?.doneAt || 0), Number(disk.backup?.doneAt || 0))
  };

  // Merge contacts added by other tabs (skip any removed/blocked in this tab)
  const diskContacts = disk.contacts || {};
  for (const [k, c] of Object.entries(diskContacts)) {
    if (!state.contacts[k] && !removedInThisTab.has(k) && !state.blockedUins?.[k]) {
      state.contacts[k] = c;
    }
  }

  // Merge blockedUins added by other tabs (skip any unblocked in this tab)
  const diskBlocked = disk.blockedUins || {};
  if (!state.blockedUins) state.blockedUins = {};
  for (const [k, v] of Object.entries(diskBlocked)) {
    if (!state.blockedUins[k] && !unblockedInThisTab.has(k)) {
      state.blockedUins[k] = v;
      delete state.contacts[k];
    }
  }

  // Merge archivedGuests added by other tabs (skip any restored/deleted in this tab)
  if (Array.isArray(disk.archivedGuests) && disk.archivedGuests.length > 0) {
    if (!Array.isArray(state.archivedGuests)) state.archivedGuests = [];
    const existingArchived = new Set(state.archivedGuests.map((a) => a?.contact?.uin).filter(Boolean));
    for (const entry of disk.archivedGuests) {
      const u = entry?.contact?.uin;
      if (!u || existingArchived.has(u) || archivedGuestMutatedUins.has(u) || state.contacts[u]) continue;
      state.archivedGuests.push(entry);
      existingArchived.add(u);
    }
    if (state.archivedGuests.length > MAX_ARCHIVED_GUESTS) {
      state.archivedGuests = state.archivedGuests.slice(0, MAX_ARCHIVED_GUESTS);
    }
  }

  mergeGroupsFrom(disk.groups, disk.groupPeers);

  // Merge chat messages missing in this tab by msg.id (sorted by ts)
  const diskChats = disk.chats || {};
  for (const [peerKey, diskMsgs] of Object.entries(diskChats)) {
    if (!Array.isArray(diskMsgs) || diskMsgs.length === 0) continue;
    // If this tab intentionally evicted/wiped a guest conversation, do not resurrect its messages
    if (removedInThisTab.has(peerKey) && !state.chats[peerKey]) continue;

    const localList = state.chats[peerKey] || [];
    const seenIds = new Set(localList.map((m) => m.id));
    let mergedAny = false;
    for (const dm of diskMsgs) {
      // 另一個分頁已經焚掉的，這個分頁不能再把內容寫回去
      if (dm?.burn?.gone && seenIds.has(dm.id)) {
        const mine = localList.find((m) => m.id === dm.id);
        if (isLiveBurn(mine)) burnToAsh(mine, dm.burn.seen);
      }
      if (dm && dm.id && !seenIds.has(dm.id) && !isWipedGroupMessage(peerKey, dm)) {
        localList.push(dm);
        seenIds.add(dm.id);
        mergedAny = true;
      }
    }
    if (mergedAny) {
      localList.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
      if (localList.length > 300) {
        localList.splice(0, localList.length - 300);
      }
      state.chats[peerKey] = localList;
    }
  }
}

/** 記下「這台登入過」（不含號碼與金鑰），並請瀏覽器不要自動清掉這個網站的資料 */
const LS_CITIZEN_MARKER = "tcq_citizen_here";
let citizenSavedNoted = false;
function noteCitizenSaved() {
  if (citizenSavedNoted) return;
  citizenSavedNoted = true;
  try {
    localStorage.setItem(LS_CITIZEN_MARKER, "1");
  } catch {
    // Ignore
  }
  try {
    navigator.storage?.persist?.().catch(() => {});
  } catch {
    // Ignore
  }
}

async function persistState({ broadcast = true, mergeDisk = true, skipCloudPush = false } = {}) {
  if (!state.identity) return false;
  if (state.identity.isGuest) {
    try {
      if (EMBED_UIN) localStorage.setItem(EMBED_GUEST_KEY, JSON.stringify(state));
      else sessionStorage.setItem(SS_GUEST_KEY, JSON.stringify(state));
      return true;
    } catch {
      return false;
    }
  }

  // Guarantee plaintext private JWKs are never persisted to IndexedDB once CryptoKeys exist
  if (isCryptoKey(state.identity.signPrivKey) && isCryptoKey(state.identity.encPrivKey)) {
    delete state.identity.signPrivJwk;
    delete state.identity.encPrivJwk;
  }

  try {
    await runVaultWriteExclusive(async () => {
      if (mergeDisk) {
        const disk = await dbGet(DB_KEY_CITIZEN);
        mergeDiskIntoCurrentState(disk);
      }
      await dbSet(DB_KEY_CITIZEN, state);
    });
    noteCitizenSaved();
    if (broadcast && syncChannel) {
      syncChannel.postMessage({ type: "state-updated", tabId: TAB_ID, ts: Date.now() });
    }
    if (!skipCloudPush) {
      scheduleAutoGoogleDrivePush();
    }
    return true;
  } catch {
    return false;
  }
}

if (syncChannel) {
  syncChannel.onmessage = async (event) => {
    const data = event.data;
    if (!data || data.tabId === TAB_ID || data.type !== "state-updated") return;
    if (!state.identity || state.identity.isGuest) return;
    const saved = await dbGet(DB_KEY_CITIZEN);
    if (!saved || !saved.identity || saved.identity.isGuest) {
      disconnectWebSocket();
      closeAllP2P();
      state = createEmptyState();
      showGateView();
      return;
    }
    if (saved.identity.id !== state.identity.id) return;
    state = normalizeLoadedState(saved);
    renderSelfCard();
    renderInviteCount();
    renderRoster();
    if (hasChat(activePeerUin) && currentNav === "chat") {
      renderChatHeader();
      renderChatTimeline();
    } else if (activePeerUin && !hasChat(activePeerUin)) {
      activePeerUin = null;
      switchNav("chat");
    }
  };
}

/* ==========================================================================
   Utilities & Helpers
   ========================================================================== */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatTime(ts) {
  const d = new Date(ts || Date.now());
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeNick(nick) {
  return String(nick || "").trim().slice(0, 24);
}

function recordSeenPacket(key) {
  if (!key) return;
  if (seenPacketKeys.has(key)) return;
  seenPacketKeys.add(key);
  if (seenPacketKeys.size > MAX_SEEN_PACKETS) {
    const oldest = seenPacketKeys.values().next().value;
    if (oldest !== undefined) seenPacketKeys.delete(oldest);
  }
}

function countOtherCitizens() {
  let n = 0;
  for (const c of Object.values(state.contacts)) {
    if ((c.tier || "other") === "other" && !c.isGuest) n += 1;
  }
  return n;
}

function getOtherTierGuests() {
  return Object.values(state.contacts).filter((c) => (c.tier || "other") === "other" && c.isGuest);
}

function setStoredUnread(id, count) {
  const chat = state.contacts[id] || state.groups?.[id];
  if (chat) chat.unread = count;
}

function incrementUnread(uin) {
  const next = (unreadMap.get(uin) || 0) + 1;
  unreadMap.set(uin, next);
  setStoredUnread(uin, next);
  return next;
}

function clearUnread(uin) {
  const prev = unreadMap.get(uin) || state.contacts[uin]?.unread || state.groups?.[uin]?.unread || 0;
  unreadMap.set(uin, 0);
  setStoredUnread(uin, 0);
  return prev > 0;
}

function checkAndRecordNewGuestBurst() {
  const now = Date.now();
  while (recentNewGuestTimestamps.length > 0 && now - recentNewGuestTimestamps[0] > 60000) {
    recentNewGuestTimestamps.shift();
  }
  if (recentNewGuestTimestamps.length >= MAX_NEW_GUESTS_PER_MINUTE) {
    if (now - lastGuestBurstToastAt >= 60000) {
      lastGuestBurstToastAt = now;
      showToast("短時間內湧入大量新訪客，已暫停建立新訪客對話");
    }
    return false;
  }
  recentNewGuestTimestamps.push(now);
  return true;
}

function sanitizeArchivedGuestMessages(rawMsgs) {
  if (!Array.isArray(rawMsgs)) return [];
  const clean = [];
  for (const m of withoutBurn(rawMsgs)) {
    if (!m || !m.id) continue;
    if (m.kind === "file") {
      // Strip large base64 payloads from archived guests to save IndexedDB space
      clean.push({
        id: m.id,
        dir: m.dir || "in",
        kind: "note",
        text: `[附件檔案：${String(m.file?.name || "未命名附件").slice(0, 60)}]`,
        ts: m.ts || Date.now(),
        via: m.via || "relay",
        locked: true
      });
    } else {
      clean.push({ ...m });
    }
  }
  return clean.slice(-30);
}

function buildArchivedGuestEntry(contact, rawMsgs) {
  return {
    contact: { ...contact, tier: "other", isGuest: true },
    messages: sanitizeArchivedGuestMessages(rawMsgs),
    archivedAt: Date.now()
  };
}

function upsertArchivedGuest(entry) {
  if (!entry?.contact?.uin) return;
  if (!Array.isArray(state.archivedGuests)) state.archivedGuests = [];
  const uin = entry.contact.uin;
  archivedGuestMutatedUins.delete(uin);
  state.archivedGuests = state.archivedGuests.filter((a) => a?.contact?.uin !== uin);
  state.archivedGuests.unshift(entry);
  if (state.archivedGuests.length > MAX_ARCHIVED_GUESTS) {
    state.archivedGuests = state.archivedGuests.slice(0, MAX_ARCHIVED_GUESTS);
  }
}

/**
 * Unread-safe guest overflow archiving (Medium #6):
 * 1st priority: oldest READ guest we never replied to.
 * 2nd priority: oldest READ guest.
 * 3rd priority (ALL 60 guests on roster are UNREAD): returns `false` so caller archives the 61st
 * incoming guest directly into `state.archivedGuests` WITHOUT evicting any unread real guest!
 */
function archiveOverflowGuestIfFull() {
  const otherGuests = getOtherTierGuests();
  if (otherGuests.length < MAX_GUEST_CONTACTS) return true;

  let madeRoom = false;
  while (otherGuests.length >= MAX_GUEST_CONTACTS) {
    const readGuests = otherGuests.filter(
      (g) => !g.unread && (unreadMap.get(g.uin) || 0) === 0 && activePeerUin !== g.uin
    );
    if (readGuests.length === 0) {
      // Protect all 60 unread guests — do NOT evict any of them!
      return false;
    }
    const readUnanswered = readGuests.filter(
      (g) => !(state.chats[g.uin] || []).some((m) => m.dir === "out")
    );
    const pool = readUnanswered.length > 0 ? readUnanswered : readGuests;
    pool.sort((a, b) => Number(a.addedAt || 0) - Number(b.addedAt || 0));
    const victim = pool[0];
    if (!victim) return false;

    upsertArchivedGuest(buildArchivedGuestEntry(victim, state.chats[victim.uin] || []));
    delete state.contacts[victim.uin];
    delete state.chats[victim.uin];
    unreadMap.delete(victim.uin);
    presenceMap.delete(victim.uin);
    composerDrafts.delete(victim.uin);
    clearPeerTyping(victim.uin);
    removedInThisTab.add(victim.uin);

    const idx = otherGuests.findIndex((g) => g.uin === victim.uin);
    if (idx >= 0) otherGuests.splice(idx, 1);
    madeRoom = true;
  }

  if (madeRoom) {
    const now = Date.now();
    if (now - lastGuestEvictToastAt >= 60000) {
      lastGuestEvictToastAt = now;
      showToast("臨時訪客名單已滿，已將最舊已讀訪客移至「已收納訪客匣」");
    }
  }
  return true;
}

function isTrustedForP2P(peerUin) {
  if (!state.identity || state.identity.isGuest) return false;
  if (state.presence.status === "invisible") return false;
  if (state.blockedUins?.[peerUin]) return false;
  const peer = state.contacts[peerUin];
  if (!peer || peer.isBot || peer.isGuest || !peer.encPub) return false;
  return peer.tier === "close" || peer.tier === "work";
}

function parseTags(str) {
  return String(str || "")
    .split(/[,，、]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function showFeedback(el, text, variant = "") {
  if (!el) return;
  if (!text) {
    el.classList.add("hidden");
    el.textContent = "";
    el.className = "inline-feedback hidden";
    return;
  }
  el.textContent = text;
  el.className = `inline-feedback ${variant}`.trim();
}

function showToast(message, { variant = "", actionLabel = "", onAction = null, duration = 4200 } = {}) {
  const el = document.createElement("div");
  el.className = `toast ${variant}`.trim();

  const textSpan = document.createElement("span");
  textSpan.textContent = message;
  el.appendChild(textSpan);

  if (actionLabel && typeof onAction === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-sm btn-primary";
    btn.textContent = actionLabel;
    btn.addEventListener("click", () => {
      onAction();
      el.remove();
    });
    el.appendChild(btn);
  }

  if (duration <= 0) {
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-sm btn-ghost";
    closeBtn.textContent = "關閉";
    closeBtn.addEventListener("click", () => el.remove());
    el.appendChild(closeBtn);
    dom.toastStack.appendChild(el);
    return;
  }

  dom.toastStack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 200ms ease";
    setTimeout(() => el.remove(), 220);
  }, duration);
}

async function copyToClipboard(text, successMsg = "已複製至剪貼簿") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, { variant: "success" });
  } catch {
    showToast("無法自動複製，請手動選取內容", { variant: "error" });
  }
}

async function apiFetch(path, options = {}) {
  const init = {
    method: options.method || "GET",
    headers: {
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (netErr) {
    const err = new Error(netErr?.message || "無法連線至伺服器，請檢查網路狀態");
    err.transient = true;
    throw err;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // R4 Medium #1: Truncated HTTP 200 JSON or Captive-Portal HTML MUST ALWAYS be treated as ambiguous/transient!
    const err = new Error(`伺服器回應格式無法解析（HTTP ${res.status}）`);
    err.status = res.status;
    err.transient = true;
    err.ambiguousResponse = true;
    throw err;
  }
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.error || `請求失敗（HTTP ${res.status}）`);
    err.status = res.status;
    err.transient = res.status >= 500 || res.status === 429 || res.status === 408;
    throw err;
  }
  return data;
}

function getDisplayNick(contact) {
  if (!contact) return "未知聯絡人";
  if (EMBED_CONFIG && String(contact.uin) === EMBED_UIN) return embedText().name;
  const uinLbl = getUinLabel(contact.uin);
  const raw = sanitizeNick(contact.nick || contact.publicProfile?.nick || "");
  if (!raw || raw === uinLbl) {
    return contact.isGuest ? "臨時訪客" : "TCQ 門牌";
  }
  return raw;
}

function getPeerPresence(uin) {
  return presenceMap.get(uin) || { status: "offline", statusText: "", vipDirect: false };
}

/** 伺服器不告訴訪客一般號碼在不在線，所以不能寫成「離線」 */
function isPresenceHidden(contact) {
  return Boolean(
    state.identity?.isGuest && contact && !contact.isBot && !contact.isGuest && !contact.publicProfile &&
    getPeerPresence(contact.uin).status === "offline"
  );
}

function isPeerOnline(uin) {
  const p = getPeerPresence(uin);
  return ONLINE_STATUSES.has(p.status);
}

function getUnusedInvites() {
  return (state.invites || []).filter((inv) => !inv.used && !inv.giftedTo);
}

function getUinLabel(id) {
  if (!id) return "";
  return String(id).startsWith("G-") ? id : `#${id}`;
}

/* ==========================================================================
   Theme & Audio Initialization
   ========================================================================== */

function hexToRgb(hex) {
  const clean = String(hex || "").replace(/^#/, "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16)
  };
}

function getStoredAccent() {
  try {
    const val = localStorage.getItem(LS_ACCENT_KEY) || "";
    return /^#[0-9a-fA-F]{6}$/.test(val) ? val.toLowerCase() : "";
  } catch {
    return "";
  }
}

function applyCustomAccentVars(hex, themeId) {
  const rootStyle = dom.html.style;
  if (!hex || themeId === "retro") {
    rootStyle.removeProperty("--accent");
    rootStyle.removeProperty("--accent-hover");
    rootStyle.removeProperty("--accent-soft");
    rootStyle.removeProperty("--accent-border");
    rootStyle.removeProperty("--accent-ink");
    return;
  }
  const rgb = hexToRgb(hex);
  if (!rgb) return;
  const lum = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
  const ink = lum > 0.56 ? "#101010" : "#ffffff";
  const shift = lum > 0.5 ? -18 : 20;
  const clamp = (n) => Math.max(0, Math.min(255, n));
  const hoverHex =
    "#" +
    [clamp(rgb.r + shift), clamp(rgb.g + shift), clamp(rgb.b + shift)]
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("");

  rootStyle.setProperty("--accent", hex);
  rootStyle.setProperty("--accent-hover", hoverHex);
  rootStyle.setProperty("--accent-soft", `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.14)`);
  rootStyle.setProperty("--accent-border", `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.44)`);
  rootStyle.setProperty("--accent-ink", ink);
}

function applyTheme(theme) {
  const entry = THEME_CATALOG.find((t) => t.id === theme) || THEME_CATALOG[0];
  const valid = entry.id;
  dom.html.setAttribute("data-theme", valid);
  if (dom.themeSelect) dom.themeSelect.value = valid;
  if (dom.themeCurrentLabel) dom.themeCurrentLabel.textContent = entry.name;

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", entry.meta);
  }
  try {
    localStorage.setItem(LS_THEME_KEY, valid);
  } catch {
    // Ignore
  }
  for (const chip of document.querySelectorAll("[data-footer-theme]")) {
    chip.classList.toggle("on", chip.dataset.footerTheme === valid);
  }
  applyCustomAccentVars(getStoredAccent(), valid);
}

function setCustomAccent(hexOrEmpty) {
  const clean = /^#[0-9a-fA-F]{6}$/.test(String(hexOrEmpty || "")) ? String(hexOrEmpty).toLowerCase() : "";
  try {
    if (clean) {
      localStorage.setItem(LS_ACCENT_KEY, clean);
    } else {
      localStorage.removeItem(LS_ACCENT_KEY);
    }
  } catch {
    // Ignore
  }
  const curTheme = dom.html.getAttribute("data-theme") || DEFAULT_THEME_ID;
  applyCustomAccentVars(clean, curTheme);
}

function openThemeCustomizerDrawer() {
  openDrawer("外觀與色系自訂", (body) => {
    const curTheme = dom.html.getAttribute("data-theme") || DEFAULT_THEME_ID;
    const curAccent = getStoredAccent();

    const themeSec = document.createElement("section");
    themeSec.className = "drawer-section";
    themeSec.innerHTML = `
      <h4>主題色系（含 1999 經典）</h4>
      <p class="field-hint">如同瀏覽器外觀設定，點選任一色票即可切換深色、淺色或 1999 經典立體斜角風格，設定僅保存在此裝置。</p>
      <div class="theme-swatch-grid"></div>
    `;
    const grid = themeSec.querySelector(".theme-swatch-grid");
    for (const item of THEME_CATALOG) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = `theme-swatch-card${item.id === curTheme ? " active" : ""}`;
      card.innerHTML = `
        <span class="theme-swatch-orb" style="background: linear-gradient(135deg, ${item.bg} 50%, ${item.accent} 50%);"></span>
        <span class="theme-swatch-meta">
          <span class="theme-swatch-name">${escapeHtml(item.name)}</span>
          <span class="theme-swatch-sub">${escapeHtml(item.sub)}</span>
        </span>
      `;
      card.addEventListener("click", () => {
        applyTheme(item.id);
        openThemeCustomizerDrawer();
      });
      grid.appendChild(card);
    }
    body.appendChild(themeSec);

    const accentSec = document.createElement("section");
    accentSec.className = "drawer-section";
    const isRetro = curTheme === "retro";
    accentSec.innerHTML = `
      <h4>自訂強調色</h4>
      <p class="field-hint">${
        isRetro
          ? "1999 經典模式固定採用傳統海軍藍與斜角灰配色；切換至其他深淺色系即可自由套用強調色。"
          : "點選下方色點或自選色碼，微調按鈕、選取框與門牌強調色。"
      }</p>
      <div class="accent-dots-row"></div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:6px;flex-wrap:wrap;">
        <label class="color-picker-wrap">
          <input type="color" class="color-picker-input" value="${escapeHtml(curAccent || (THEME_CATALOG.find((t) => t.id === curTheme)?.accent || "#c8a856"))}" ${isRetro ? "disabled" : ""}>
          <span class="field-hint">自選任意色碼</span>
        </label>
        <button type="button" class="btn btn-sm" data-role="reset-accent" ${!curAccent || isRetro ? "disabled" : ""}>恢復此色系預設色</button>
      </div>
    `;

    const dotsRow = accentSec.querySelector(".accent-dots-row");
    for (const preset of ACCENT_PRESETS) {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = `accent-dot${curAccent === preset.hex.toLowerCase() ? " active" : ""}`;
      dot.style.backgroundColor = preset.hex;
      dot.title = preset.name;
      dot.disabled = isRetro;
      dot.addEventListener("click", () => {
        setCustomAccent(preset.hex);
        openThemeCustomizerDrawer();
      });
      dotsRow.appendChild(dot);
    }

    const colorInput = accentSec.querySelector(".color-picker-input");
    colorInput.addEventListener("input", (e) => {
      setCustomAccent(e.target.value);
    });
    colorInput.addEventListener("change", () => {
      openThemeCustomizerDrawer();
    });

    accentSec.querySelector('[data-role="reset-accent"]').addEventListener("click", () => {
      setCustomAccent("");
      openThemeCustomizerDrawer();
    });

    body.appendChild(accentSec);
  });
}

function updateAudioButton() {
  const muted = isMuted();
  dom.btnAudioToggle.setAttribute("aria-pressed", String(muted));
  dom.icoAudioOn.classList.toggle("hidden", muted);
  dom.icoAudioOff.classList.toggle("hidden", !muted);
  dom.audioToggleLabel.textContent = muted ? "已靜音" : "音效開啟";
}

/* ==========================================================================
   Slide-Over Drawer System
   ========================================================================== */

function needsBackup() {
  if (!state.identity || state.identity.isGuest) return false;
  return Number(state.backup?.neededAt || 0) > Number(state.backup?.doneAt || 0);
}

function markBackupNeeded() {
  state.backup = { neededAt: Math.max(Date.now(), Number(state.backup?.doneAt || 0) + 1), doneAt: Number(state.backup?.doneAt || 0) };
}

function renderBackupBanner() {
  const show = needsBackup();
  dom.backupBanner.classList.toggle("hidden", !show);
  if (show) {
    dom.backupBannerText.textContent = gdriveCfg?.vaultMissing
      ? "Google Drive 裡的備份不見了，請重新備份一次。"
      : `還沒備份。換手機或清掉瀏覽器，${getUinLabel(state.identity.id)} 就回不來了。`;
  }
  dom.workspace.classList.toggle("has-guest-banner", show || Boolean(state.identity?.isGuest));
}

let drawerGuardsBackup = false;

/** 使用者按 ×、灰底或 Esc；還沒備份時先攔一次 */
function requestCloseDrawer() {
  if (!drawerGuardsBackup || !needsBackup()) {
    closeDrawer();
    return;
  }
  if (dom.drawerPanel.querySelector(".drawer-confirm")) return;
  const box = document.createElement("div");
  box.className = "drawer-confirm";
  box.setAttribute("role", "alertdialog");
  box.setAttribute("aria-label", "還沒備份");
  box.innerHTML = `
    <div class="drawer-confirm-card">
      <h4>還沒備份</h4>
      <p>換手機或清掉瀏覽器，${escapeHtml(getUinLabel(state.identity.id))} 就回不來了，我們也救不回來。</p>
      <button type="button" class="btn btn-primary" data-role="stay">先備份</button>
      <button type="button" class="btn" data-role="leave">我知道，先聊</button>
    </div>
  `;
  box.querySelector('[data-role="stay"]').addEventListener("click", () => {
    box.remove();
    dom.drawerBody.querySelector('input[name="backupPass"]')?.focus();
  });
  box.querySelector('[data-role="leave"]').addEventListener("click", closeDrawer);
  dom.drawerPanel.appendChild(box);
  box.querySelector('[data-role="stay"]').focus();
}

function openDrawer(title, renderFn, { keepBackupJwks = false, guardBackup = false } = {}) {
  cancelLinkSession();
  dom.drawerPanel.querySelector(".drawer-confirm")?.remove();
  drawerGuardsBackup = guardBackup;
  if (!keepBackupJwks) {
    ephemeralBackupJwks = null;
  }
  dom.drawerTitle.textContent = title;
  dom.drawerBody.innerHTML = "";
  renderFn(dom.drawerBody);
  dom.drawerBackdrop.classList.add("open");
  dom.drawerPanel.classList.add("open");
  dom.drawerPanel.setAttribute("aria-hidden", "false");
}

/* 首頁的領號／登入面板：網址 #get、#login 決定開關，手機的返回鍵也能關掉 */
const GATE_PANEL_TABS = { "#get": "redeem", "#login": "restore" };
let gatePanelPushed = false;
let gatePanelOpener = null;

function setGatePanelOpen(open) {
  if (!dom.gatePanel) return;
  const wasOpen = dom.gatePanel.classList.contains("open");
  dom.gatePanel.classList.toggle("open", open);
  dom.gatePanelBackdrop.classList.toggle("open", open);
  dom.gatePanel.inert = !open;
  document.body.classList.toggle("gate-panel-open", open);
  if (open && !wasOpen) {
    gatePanelOpener = document.activeElement;
    dom.claimWinTitle.focus({ preventScroll: true });
  } else if (!open && wasOpen) {
    gatePanelPushed = false;
    gatePanelOpener?.focus?.({ preventScroll: true });
    gatePanelOpener = null;
  }
}

function syncGatePanelFromHash() {
  const tab = GATE_PANEL_TABS[window.location.hash];
  const show = Boolean(tab) && !homePeek && !dom.gateView.classList.contains("hidden");
  if (show) {
    $("gate-tab-redeem").classList.toggle("hidden", tab !== "redeem");
    $("gate-tab-restore").classList.toggle("hidden", tab !== "restore");
    dom.claimWinTitle.textContent = tab === "restore" ? "登入你的號碼" : "領一個號碼";
    for (const btn of dom.gatePanel.querySelectorAll("[data-gate-tab]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.gateTab === tab));
    }
    $("gate-panel-body").scrollTop = 0;
  }
  setGatePanelOpen(show);
}

function clearGatePanelHash() {
  if (GATE_PANEL_TABS[window.location.hash]) {
    window.history.replaceState({}, "", window.location.pathname + window.location.search);
  }
}

function setLinkFieldOpen(open) {
  dom.linkField.classList.toggle("hidden", !open);
  dom.btnToggleLinkField.setAttribute("aria-expanded", String(open));
}

/** 登入說明分手機與電腦兩種，預設依目前裝置判斷 */
function setLoginDevice(device) {
  for (const btn of dom.gatePanel.querySelectorAll("[data-login-device]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.loginDevice === device));
  }
  for (const el of dom.gatePanel.querySelectorAll("[data-device-only]")) {
    el.classList.toggle("hidden", el.dataset.deviceOnly !== device);
  }
  // 手機掃碼就好，貼連結的欄位先收起來
  dom.btnToggleLinkField.classList.toggle("hidden", device !== "phone");
  setLinkFieldOpen(device !== "phone");
}

/* ---------- 登入中看首頁：連線和對話都留著 ---------- */

let homePeek = null; // { nav } 看首頁前停在哪一頁

function openHome() {
  if (homePeek || !state.identity || EMBED_UIN) return;
  if (activePeerUin) composerDrafts.set(activePeerUin, dom.composerInput.value);
  stopVoice();
  homePeek = { nav: currentNav };
  // 訪客的對話只活在這個分頁，連去客服要另開，免得被蓋掉
  $("link-footer-contact").target = state.identity.isGuest ? "_blank" : "";
  currentNav = "home"; // 不算正在看對話，新訊息才會標未讀
  document.body.classList.add("home-peek");
  dom.workspace.classList.add("hidden");
  dom.workspace.classList.remove("mobile-stage-open");
  dom.gateView.classList.remove("hidden");
  window.history.pushState({ tcqHome: true }, "", window.location.pathname + window.location.search);
  window.scrollTo(0, 0);
}

function closeHome() {
  if (!homePeek) return;
  currentNav = homePeek.nav;
  if (window.location.hash) window.history.replaceState({}, "", window.location.pathname + window.location.search);
  enterWorkspaceView();
  window.scrollTo(0, 0);
  if (currentNav === "chat" && mobileStageOpen && hasChat(activePeerUin)) selectPeerChat(activePeerUin);
}

function endHomePeek() {
  $("link-footer-contact").target = "";
  if (homePeek && currentNav === "home") currentNav = homePeek.nav;
  homePeek = null;
  document.body.classList.remove("home-peek");
}

function switchGatePanelTab(tab) {
  window.history.replaceState({}, "", tab === "restore" ? "#login" : "#get");
  syncGatePanelFromHash();
}

function closeGatePanel() {
  if (gatePanelPushed) {
    window.history.back();
    return;
  }
  clearGatePanelHash();
  setGatePanelOpen(false);
}

function openPrivacyPolicyDrawer() {
  openDrawer("隱私與可見資料邊界", (body) => {
    const sec1 = document.createElement("section");
    sec1.className = "drawer-section";
    sec1.innerHTML = `
      <h4>1. 我們看不到、也不預設收集的資料</h4>
      <p class="field-hint">一般門牌互聊採裝置端端對端加密架構（X25519 金鑰協商 + AES-256-GCM 密封加密 + Ed25519 收件綁定簽章），以下資料不會以明文留存於伺服器：</p>
      <div class="kv-line"><span class="kv-key">個人對話與附件</span><span class="kv-val">發送前於瀏覽器端加密，一般門牌互聊伺服器無私鑰可解開</span></div>
      <div class="kv-line"><span class="kv-key">閱後即焚</span><span class="kv-val">對方打開後倒數，兩邊的內容都刪除，不放進備份；只留一行「已刪除」。寄件人會知道你打開了。擋不住截圖或改過的程式</span></div>
      <div class="kv-line"><span class="kv-key">好友名單與分組</span><span class="kv-val">完整名單只存在你的瀏覽器、備份檔（.tcqkey）或自選綁定的個人 Google Drive。上線時伺服器會拿到名單上的號碼（不含暱稱與分組）以回報誰在線，離線就清掉，不寫進資料庫</span></div>
      <div class="kv-line"><span class="kv-key">你的裝置</span><span class="kv-val">每台一組隨機代號與最後上線時間，用來同步對話；不含機型，14 天沒上線就刪。還沒上線的那台會各留一份加密副本，最多 24 小時</span></div>
      <div class="kv-line"><span class="kv-key">手機與電子郵件</span><span class="kv-val">領號與聊天不收。只有你選擇把備份寄到 Email 時才會用到信箱，交給寄信商（Resend）寄出那一封，我們的資料庫不存，也不綁定號碼</span></div>
    `;

    const sec2 = document.createElement("section");
    sec2.className = "drawer-section";
    sec2.innerHTML = `
      <h4>2. 運作所需的必要技術資料與自動清除時程</h4>
      <div class="kv-line"><span class="kv-key">門牌號碼與公鑰</span><span class="kv-val">保存於目錄供他人加密投遞與驗證簽章</span></div>
      <div class="kv-line"><span class="kv-key">即時連線路由</span><span class="kv-val">轉送當下需於記憶體識別收發編號，不留存歷史通聯日誌</span></div>
      <div class="kv-line"><span class="kv-key">小群組</span><span class="kv-val">群組名稱、名單與內容只存在成員的裝置，每則訊息替每位成員各加密一份。伺服器不知道是哪個群組，但看得出這是群組訊息，也可能從時間推測哪些號碼常一起聊</span></div>
      <div class="kv-line"><span class="kv-key">離線密封信箱</span><span class="kv-val">僅限正式號碼互傳，密文最長暫放 24 小時、收訖即刪。寄給離線或隱身的人另留一筆打亂過的計數代碼（含大小與時間），用來限制則數，最多 24 小時</span></div>
      <div class="kv-line"><span class="kv-key">背景推播端點（選用）</span><span class="kv-val">開啟推播時儲存瀏覽器隨機推播網址以發送 0-byte 空訊號；關閉或失效（410）即刪</span></div>
      <div class="kv-line"><span class="kv-key">防灌號與訪客防洗版</span><span class="kv-val">不存明文 IP；加鹽網段雜湊於領號留 24 小時、訪客連線、寄信與官方 AI 問答計次留 1～24 小時後排程自動清除</span></div>
      <div class="kv-line"><span class="kv-key">首頁人次</span><span class="kv-val">首頁、說明頁與「領號成功」各記一次給 Google Analytics（來源網站、瀏覽器），不含號碼；Google 會看到 IP，用來換算大概地區。關掉分頁編號就作廢。聊天畫面與號碼頁不記，也不載入 Google 的統計程式。瀏覽器開了「不要追蹤」就完全不送</span></div>
    `;

    const sec3 = document.createElement("section");
    sec3.className = "drawer-section";
    sec3.innerHTML = `
      <h4>3. 官方 #100 客服、自架 AI 節點與熟人 P2P 注意事項</h4>
      <p class="field-hint">• <strong>官方 #100（TCQ 客服）例外揭露</strong>：#100 由官方直接託管於同台 Cloudflare Worker 雲端伺服器（私鑰存於官方資料庫）並串接 Google Gemini 模型（已設定 store:false 關閉對話存檔且付費層不拿來訓練模型；Google 仍會依防濫用政策短期暫存請求），因此傳給 #100 的提問官方客服引擎與模型商可讀取。開拓廣場上的官方 AI 角色（巷口阿嬤、毒舌編輯等）也是同樣做法。請 #176（94Eat）找店時，你說的地名會傳給 94eat.com 與 Google 地圖查詢，不附你的號碼。</p>
      <p class="field-hint">• <strong>外部自架 AI Bot / 工作區節點</strong>：私鑰僅在架設者自家電腦上，TCQ 官方平台看不到內容，但架設該節點的主人（及其選用的模型服務商）可讀取解封後的訊息。</p>
      <p class="field-hint">• <strong>熟人 WebRTC P2P 直傳</strong>：僅在雙方互加於熟人分層（摯友或工作）且非隱身時啟動點對點直傳；對陌生人與臨時訪客一律走伺服器加密中繼，保護你的真實公網 IP 不外洩。</p>
    `;

    body.append(sec1, sec2, sec3);
  });
}

function openTermsDisclaimerDrawer() {
  openDrawer("使用規範與免責聲明", (body) => {
    const sec1 = document.createElement("section");
    sec1.className = "drawer-section";
    sec1.innerHTML = `
      <h4>1. 私鑰自管與遺失免責</h4>
      <p class="field-hint">TCQ 不保管使用者私鑰與密碼。換裝置或清除瀏覽器資料後，須憑自行保存之備份檔（.tcqkey）與原設定密碼還原；兩者任一遺失時，平台於技術上無法代為重設或救回帳號與對話。</p>
    `;

    const sec2 = document.createElement("section");
    sec2.className = "drawer-section";
    sec2.innerHTML = `
      <h4>2. 合法使用與防制濫用規範</h4>
      <p class="field-hint">嚴禁利用本服務從事詐欺、釣魚、假冒他人、散播惡意程式、未經同意之大量垃圾訊息騷擾，或任何違反中華民國法令之行為。若經檢舉查證或觸發自動化防濫用機制，平台得下架公開掛牌或限制連線。</p>
    `;

    const sec3 = document.createElement("section");
    sec3.className = "drawer-section";
    sec3.innerHTML = `
      <h4>3. 門牌資源回收與服務可用性</h4>
      <p class="field-hint">• 免費核發之 100–999 號段於全站剩餘空號低於 100 組時，系統得自動釋出連續超過 90 天未連線之閒置門牌；若使用人數持續增加，系統亦將視情況開放 4 位數門牌號段。</p>
      <p class="field-hint">• 本服務由薩摩創意（Satsuma Creative）依現況提供，不保證網路零中斷，重要聯絡人與紀錄請定期重新備份。</p>
    `;

    const sec4 = document.createElement("section");
    sec4.className = "drawer-section";
    sec4.innerHTML = `
      <h4>4. 第三方自架節點責任歸屬</h4>
      <p class="field-hint">使用者或外部開發者自行架設並接入本網路之 AI Bot 節點，其模型選用、回覆內容與第三方 API 費用均由該節點架設者自行負責。</p>
    `;

    body.append(sec1, sec2, sec3, sec4);
  });
}

function closeDrawer() {
  cancelLinkSession();
  dom.drawerPanel.querySelector(".drawer-confirm")?.remove();
  drawerGuardsBackup = false;
  renderBackupBanner();
  ephemeralBackupJwks = null;
  dom.drawerBackdrop.classList.remove("open");
  dom.drawerPanel.classList.remove("open");
  dom.drawerPanel.setAttribute("aria-hidden", "true");
}

/* ==========================================================================
   Boot & URL Routing (/<uin> Dual-Track Entry)
   ========================================================================== */

/**
 * Reconcile an interrupted two-phase key rotation (`state.identity.pendingRotation`) against the server directory:
 * - Ironclad Rule (R4 Medium #1): NEVER delete `pendingRotation` unless `/api/lookup` returns a valid JSON account
 *   proving the server STILL holds `state.identity.signPub` (or another device rotated to a third key).
 *   Truncated HTTP 200 responses, Captive Wi-Fi HTML portals, or offline errors ALWAYS preserve `pendingRotation`!
 */
async function reconcilePendingKeyRotation({ allowClearOnConfirmedOld = false } = {}) {
  const pending = state.identity?.pendingRotation;
  if (
    !state.identity ||
    state.identity.isGuest ||
    !pending ||
    !pending.signPub ||
    !pending.encPub ||
    !pending.signPrivKey ||
    !pending.encPrivKey
  ) {
    return "none";
  }

  try {
    const res = await apiFetch(`/api/lookup/${encodeURIComponent(state.identity.id)}`);
    const serverUin = String(res.account?.uin || "");
    const serverSignPub = String(res.account?.signPub || "");
    if (serverUin !== String(state.identity.id) || !/^[A-Za-z0-9_-]{43}$/.test(serverSignPub)) {
      // Malformed / captive-portal JSON response — keep pendingRotation intact!
      return "deferred";
    }

    const retiredEntry = {
      encPub: state.identity.encPub,
      encPrivKey: state.identity.encPrivKey || undefined,
      encPrivJwk: state.identity.encPrivKey ? undefined : state.identity.encPrivJwk,
      retiredAt: Date.now()
    };
    const nextPrevEncKeys = pruneRetiredEncKeys([...(state.identity.prevEncKeys || []), retiredEntry]);

    if (serverSignPub === pending.signPub) {
      // Case A: server already committed the rotation before disconnect/truncation!
      state.identity = {
        id: state.identity.id,
        isGuest: false,
        signPub: pending.signPub,
        encPub: pending.encPub,
        signPrivKey: pending.signPrivKey,
        encPrivKey: pending.encPrivKey,
        prevEncKeys: nextPrevEncKeys
      };
      if (!pending.fromOtherDevice) markBackupNeeded();
      await persistState({ mergeDisk: false });
      shouldBroadcastKeyRotated = !pending.fromOtherDevice;
      closeAllP2P();
      if (!pending.forDeviceLink) {
        showToast("已完成金鑰輪換自動對帳，請到「備份與裝置」重新備份", { variant: "success" });
      }
      return "committed";
    }

    if (serverSignPub === state.identity.signPub) {
      if (pending.fromOtherDevice) {
        // 換鑰由另一台裝置發起；伺服器尚未換鑰就不代為送出，剛收到的先保留等對方完成
        if (Date.now() - Number(pending.ts || 0) < 60000) return "deferred";
        delete state.identity.pendingRotation;
        await persistState({ mergeDisk: false });
        return "stale";
      }
      if (allowClearOnConfirmedOld) {
        // Confirmed by /api/lookup that server STILL holds old key after an explicit server 4xx rejection
        delete state.identity.pendingRotation;
        await persistState({ mergeDisk: false });
        return "cleared_confirmed_old";
      }

      // Case B: request hadn't reached server before disconnect — re-sign with old + new local CryptoKeys and commit now!
      const nowTs = Date.now();
      const msgText = `rotate-keys:${state.identity.id}:${pending.signPub}:${pending.encPub}:${nowTs}`;
      const oldSig = await signText(msgText, getSigningKey(state.identity));
      const newSig = await signText(msgText, pending.signPrivKey);

      try {
        await apiFetch("/api/rotate-keys", {
          method: "POST",
          body: {
            uin: state.identity.id,
            newSignPub: pending.signPub,
            newEncPub: pending.encPub,
            ts: nowTs,
            oldSig,
            newSig
          }
        });
      } catch (rotErr) {
        // Re-verify directory before deciding — maybe HTTP 200 truncated AFTER server committed!
        try {
          const checkAgain = await apiFetch(`/api/lookup/${encodeURIComponent(state.identity.id)}`);
          if (checkAgain.account?.signPub === pending.signPub) {
            state.identity = {
              id: state.identity.id,
              isGuest: false,
              signPub: pending.signPub,
              encPub: pending.encPub,
              signPrivKey: pending.signPrivKey,
              encPrivKey: pending.encPrivKey,
              prevEncKeys: nextPrevEncKeys
            };
            if (!pending.fromOtherDevice) markBackupNeeded();
            await persistState({ mergeDisk: false });
            shouldBroadcastKeyRotated = true;
            closeAllP2P();
            if (!pending.forDeviceLink) {
              showToast("已完成金鑰輪換自動對帳，請到「備份與裝置」重新備份", { variant: "success" });
            }
            return "committed";
          }
          if (!rotErr?.transient && checkAgain.account?.signPub === state.identity.signPub) {
            delete state.identity.pendingRotation;
            await persistState({ mergeDisk: false });
            return "cleared_confirmed_old";
          }
        } catch {
          // Still offline or ambiguous — preserve pendingRotation!
        }
        return "deferred";
      }

      state.identity = {
        id: state.identity.id,
        isGuest: false,
        signPub: pending.signPub,
        encPub: pending.encPub,
        signPrivKey: pending.signPrivKey,
        encPrivKey: pending.encPrivKey,
        prevEncKeys: nextPrevEncKeys
      };
      if (!pending.fromOtherDevice) markBackupNeeded();
      await persistState({ mergeDisk: false });
      shouldBroadcastKeyRotated = true;
      closeAllP2P();
      if (!pending.forDeviceLink) {
        showToast("已自動補送並完成金鑰輪換對帳，請到「備份與裝置」重新備份", { variant: "success" });
      }
      return "committed";
    }

    // Valid directory lookup proved another device already rotated to a 3rd key
    delete state.identity.pendingRotation;
    await persistState({ mergeDisk: false });
    return "stale";
  } catch {
    // Any lookup error (network down, captive portal HTML, timeout, 5xx) MUST preserve pendingRotation!
    return "deferred";
  }
}

async function boot() {
  // Restore theme & audio UI (first-time visitors default to "mist" / 冰川淺藍)
  const storedTheme = (() => {
    try {
      return localStorage.getItem(LS_THEME_KEY) || DEFAULT_THEME_ID;
    } catch {
      return DEFAULT_THEME_ID;
    }
  })();
  applyTheme(storedTheme);
  updateAudioButton();

  // Unlock Web Audio on first user interaction
  const onFirstGesture = () => {
    unlockAudio();
    window.removeEventListener("pointerdown", onFirstGesture);
    window.removeEventListener("keydown", onFirstGesture);
  };
  window.addEventListener("pointerdown", onFirstGesture, { passive: true });
  window.addEventListener("keydown", onFirstGesture, { passive: true });

  // Register Service Worker & handle background wake message
  if ("serviceWorker" in navigator && !EMBED_UIN) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
    navigator.serviceWorker.addEventListener("message", (ev) => {
      if (ev.data?.type === "tcq-push-wake" && (!ws || ws.readyState !== WebSocket.OPEN)) {
        connectWebSocket();
      }
    });
  }

  // Restore clean window title when user returns to foreground (Web & Tauri desktop tray window)
  const baseDocTitle = document.title;
  window.addEventListener("focus", () => {
    if (document.title !== baseDocTitle) document.title = baseDocTitle;
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && document.title !== baseDocTitle) {
      document.title = baseDocTitle;
    }
  });

  bindGlobalEvents();

  if (EMBED_UIN) {
    await startEmbedMode();
    return;
  }

  // 掃碼加裝置：公鑰在 # 之後，取出後立刻清掉網址
  const linkHostPub = /^\/link\/?$/.test(window.location.pathname) ? parseLinkText(window.location.hash) : null;
  if (/^\/link\/?$/.test(window.location.pathname)) {
    window.history.replaceState({}, "", "/");
  }

  const uinMatch = window.location.pathname.match(/^\/(\d{1,9})\/?$/);
  const rawRouteUin = uinMatch ? uinMatch[1] : null;
  const routeTargetUin = rawRouteUin ? (LEGACY_UIN_MAP[rawRouteUin] || rawRouteUin) : null;

  // Migrate legacy localStorage fallback into IndexedDB BEFORE removing it (prevents losing old sessions)
  await needsX25519DiskWrap();
  let savedCitizen = null;
  let bootReadFailed = false;
  for (const wait of [0, 250, 800, 2000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      savedCitizen = await dbGetStrict(DB_KEY_CITIZEN);
      bootReadFailed = false;
      break;
    } catch {
      bootReadFailed = true;
    }
  }
  if (!savedCitizen) {
    try {
      const rawFallback = localStorage.getItem(LEGACY_LS_FALLBACK_KEY);
      if (rawFallback) {
        const parsedFallback = JSON.parse(rawFallback);
        if (parsedFallback?.identity && !parsedFallback.identity.isGuest) {
          savedCitizen = parsedFallback;
          await dbSet(DB_KEY_CITIZEN, savedCitizen);
        }
      }
    } catch {
      // Ignore malformed legacy localStorage fallback
    }
  }
  try {
    localStorage.removeItem(LEGACY_LS_FALLBACK_KEY);
  } catch {
    // Ignore
  }

  if (savedCitizen && savedCitizen.identity && !savedCitizen.identity.isGuest) {
    const prevId = savedCitizen.identity.id;
    state = normalizeLoadedState(savedCitizen);

    const hasLegacyUnlockedJwks = Boolean(
      state.identity.signPrivJwk &&
      state.identity.encPrivJwk &&
      (!isCryptoKey(state.identity.signPrivKey) || !isCryptoKey(state.identity.encPrivKey))
    );

    if (hasLegacyUnlockedJwks) {
      // Preserve legacy JWKs so user can back up .tcqkey FIRST before locking into non-extractable CryptoKey!
      ephemeralBackupJwks = {
        id: state.identity.id,
        signPrivJwk: state.identity.signPrivJwk,
        encPrivJwk: state.identity.encPrivJwk
      };
      if (state.identity.id !== prevId || savedCitizen._uinMigrated) {
        await persistState({ broadcast: false, mergeDisk: false });
      }
    } else {
      const scrubbed = await upgradeIdentityToNonExtractable(state.identity);
      if (state.identity.id !== prevId || savedCitizen._uinMigrated || scrubbed) {
        await persistState({ broadcast: false, mergeDisk: false });
      }
    }

    // Reconcile any crash-interrupted key rotation BEFORE connecting WebSocket (R3 High #2)
    await reconcilePendingKeyRotation();
    await loadGdriveSyncConfigForCurrentUin();

    enterWorkspaceView();
    // 從說明頁點 LOGO 或「首頁的常見問題」過來
    const homeAnchor = window.location.hash;
    if (["#home", "#faq", "#compare"].includes(homeAnchor)) {
      window.history.replaceState({}, "", window.location.pathname + window.location.search);
      openHome();
      if (homeAnchor !== "#home") window.location.hash = homeAnchor;
    }
    connectWebSocket();
    await refreshAllContactsFromDirectory();

    if (linkHostPub) {
      openJoinDeviceDrawer(linkHostPub);
    } else if (hasLegacyUnlockedJwks) {
      openLegacyKeyUpgradeDrawer();
    } else if (routeTargetUin && routeTargetUin !== state.identity.id) {
      if (state.blockedUins?.[routeTargetUin]) {
        showToast(`門牌 #${routeTargetUin} 位於你的封鎖名單中，已略過直連。`, { variant: "error" });
      } else if (state.contacts[routeTargetUin]) {
        selectPeerChat(routeTargetUin);
      } else {
        openDirectRouteConfirmDrawer(routeTargetUin);
      }
    }
    return;
  }

  if (routeTargetUin) {
    await enterInstantGuestMode(routeTargetUin);
    return;
  }

  let hadCitizenHere = false;
  try {
    hadCitizenHere = localStorage.getItem(LS_CITIZEN_MARKER) === "1";
  } catch {
    // Ignore
  }
  showGateView(
    bootReadFailed
      ? "這台的資料暫時讀不到。請把 TCQ 整個關掉再打開；先不要重新領號或登入，原本的號碼和對話可能都還在。"
      : hadCitizenHere
        ? "這台原本登入過，但資料讀不到了（可能被系統清掉）。請用備份或「加裝置」把號碼加回來。"
        : ""
  );
  if (linkHostPub) openJoinDeviceDrawer(linkHostPub);
}

async function openDirectRouteConfirmDrawer(targetUin) {
  let account = null;
  try {
    const res = await apiFetch(`/api/lookup/${encodeURIComponent(targetUin)}`);
    account = res.account;
  } catch (err) {
    showToast(`無法讀取門牌 #${targetUin}：${err.message}`, { variant: "error" });
    return;
  }

  const nick = sanitizeNick(account.publicProfile?.nick || "") || `門牌 #${account.uin}`;
  const bio = account.publicProfile?.bio || "對方未設定公開掛牌簡介。";
  const defaultTier = account.isBot ? "bot" : "other";

  openDrawer(`確認加入門牌 #${account.uin}`, (body) => {
    const sec = document.createElement("section");
    sec.className = "drawer-section";
    sec.innerHTML = `
      <h4>透過直連網址開啟對話</h4>
      <p class="field-hint">為保護你的隱私與暱稱，直接開啟門牌連結不會自動送出打招呼封包或加入摯友分層。請確認要加入的分層：</p>
      <div class="kv-line"><span class="kv-key">門牌號碼</span><span class="kv-val mono">#${escapeHtml(account.uin)}</span></div>
      <div class="kv-line"><span class="kv-key">公開名稱</span><span class="kv-val">${escapeHtml(nick)}</span></div>
      <div class="kv-line"><span class="kv-key">簡介</span><span class="kv-val">${escapeHtml(bio)}</span></div>
      <div class="field" style="margin-top:6px;">
        <label class="field-label" for="direct-add-tier">加入至聯絡人分層</label>
        <select id="direct-add-tier" class="select select-sm">
          <option value="other"${defaultTier === "other" ? " selected" : ""}>臨時 / 待確認（建議）</option>
          <option value="work">工作</option>
          <option value="close">摯友</option>
          <option value="bot"${defaultTier === "bot" ? " selected" : ""}>AI 夥伴</option>
        </select>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">
        <button type="button" class="btn btn-primary btn-sm" data-act="add-silent">僅加入本機名單並開啟對話</button>
        ${!account.isBot ? `<button type="button" class="btn btn-sm" data-act="add-hello">加入並送出加密名片</button>` : ""}
        <button type="button" class="btn btn-sm btn-ghost" data-act="cancel">略過</button>
      </div>
    `;

    const tierSelect = sec.querySelector("#direct-add-tier");
    const doAdd = async (sendHello) => {
      const chosenTier = tierSelect.value || defaultTier;
      await openOrAddContactByUin(account.uin, chosenTier, sendHello);
      closeDrawer();
      if (window.location.pathname !== "/") {
        window.history.replaceState({}, "", "/");
      }
    };

    sec.querySelector('[data-act="add-silent"]').addEventListener("click", () => doAdd(false));
    const helloBtn = sec.querySelector('[data-act="add-hello"]');
    if (helloBtn) {
      helloBtn.addEventListener("click", () => doAdd(true));
    }
    sec.querySelector('[data-act="cancel"]').addEventListener("click", () => {
      closeDrawer();
      if (window.location.pathname !== "/") {
        window.history.replaceState({}, "", "/");
      }
    });

    body.appendChild(sec);
  });
}

function normalizeLoadedState(raw) {
  const base = createEmptyState();
  const next = {
    ...base,
    ...raw,
    version: 2,
    profile: { ...base.profile, ...(raw.profile || {}) },
    presence: { ...base.presence, ...(raw.presence || {}) },
    collapsedTiers: { ...(raw.collapsedTiers || {}) },
    blockedUins: { ...(raw.blockedUins || {}) },
    contacts: {},
    archivedGuests: Array.isArray(raw.archivedGuests) ? raw.archivedGuests.slice(0, MAX_ARCHIVED_GUESTS) : [],
    invites: Array.isArray(raw.invites) ? raw.invites : [],
    inviteClaimEligibleAt: raw.inviteClaimEligibleAt || null,
    workspaces: {},
    groups: {},
    groupPeers: cleanGroupPeers(raw.groupPeers),
    chats: {}
  };
  for (const rawGroup of Object.values(raw.groups || {})) {
    const g = cleanGroup(rawGroup);
    if (!g) continue;
    next.groups[g.id] = g;
    if (g.unread > 0) unreadMap.set(g.id, g.unread);
  }

  // Fix Audit #9: 自動清理先前被瀏覽器密碼管理員誤填進狀態短語的 Google OAuth Client ID
  if (String(next.presence?.statusText || "").includes(".apps.googleusercontent.com")) {
    next.presence.statusText = "";
    raw._uinMigrated = true;
  }

  // Prune expired retired X25519 decryption keys (>30 days)
  if (next.identity?.prevEncKeys) {
    next.identity = {
      ...next.identity,
      prevEncKeys: pruneRetiredEncKeys(next.identity.prevEncKeys)
    };
  }

  // Seamless UIN migration: 80001 -> 100, 10001 -> 101, 10002 -> 102
  if (next.identity?.id && LEGACY_UIN_MAP[next.identity.id]) {
    const oldId = next.identity.id;
    const newId = LEGACY_UIN_MAP[oldId];
    next.identity = { ...next.identity, id: newId };
    if (next.profile.nick === `公民 ${oldId}` || next.profile.nick === `#${oldId}`) {
      next.profile.nick = `公民 ${newId}`;
    }
    if (next.presence.plazaNick === `公民 ${oldId}`) {
      next.presence.plazaNick = `公民 ${newId}`;
    }
    raw._uinMigrated = true;
  }
  if (next.identity?.targetUin && LEGACY_UIN_MAP[next.identity.targetUin]) {
    next.identity = { ...next.identity, targetUin: LEGACY_UIN_MAP[next.identity.targetUin] };
    raw._uinMigrated = true;
  }

  for (const [k, c] of Object.entries(raw.contacts || {})) {
    const mapped = LEGACY_UIN_MAP[k] || k;
    if (mapped !== k) raw._uinMigrated = true;
    let updatedNick =
      c?.nick === `#${k}` ? `#${mapped}` : c?.nick === `公民 ${k}` ? `公民 ${mapped}` : c?.nick;
    if (mapped === "100" && (updatedNick === "薩摩敲敲 AI 店長" || updatedNick === "薩摩 AI 店長")) {
      updatedNick = "TCQ 客服";
      raw._uinMigrated = true;
    }
    const unreadCount = Math.max(0, Number(c?.unread || 0));
    const trustedWs = Boolean(c?.trustedWorkspace);
    next.contacts[mapped] = {
      ...c,
      uin: mapped,
      nick: sanitizeNick(updatedNick),
      unread: unreadCount,
      trustedWorkspace: trustedWs
    };
    if (trustedWs && raw.workspaces?.[k]) {
      next.workspaces[mapped] = raw.workspaces[k];
    }
    if (unreadCount > 0) {
      unreadMap.set(mapped, unreadCount);
    }
  }

  for (const [k, msgs] of Object.entries(raw.chats || {})) {
    const mapped = LEGACY_UIN_MAP[k] || k;
    if (mapped !== k) raw._uinMigrated = true;
    const combined = [...(next.chats[mapped] || []), ...(Array.isArray(msgs) ? msgs : [])];
    const seenIds = new Set();
    const deduped = [];
    for (const item of combined) {
      if (!item || typeof item !== "object") continue;
      const normId =
        typeof item.id === "string" && item.id.startsWith("wsmsg:")
          ? `ws:${item.id.slice("wsmsg:".length)}`
          : item.id;
      if (normId && seenIds.has(normId)) continue;
      if (normId) seenIds.add(normId);
      deduped.push(normId !== item.id ? { ...item, id: normId } : item);
    }
    next.chats[mapped] = deduped;
  }

  return next;
}

/* ==========================================================================
   Gate / Onboarding View
   ========================================================================== */

function showGateView(initialError = "") {
  if (EMBED_UIN) {
    postToEmbedHost("failed");
    return;
  }
  endHomePeek();
  disconnectWebSocket();
  closeAllP2P();
  activePeerUin = null;

  dom.gateView.classList.remove("hidden");
  dom.workspace.classList.add("hidden");
  if (dom.topbar) dom.topbar.classList.add("hidden");
  dom.primaryNav.classList.add("hidden");
  dom.wsPill.classList.add("hidden");
  dom.btnInvitesTop.classList.add("hidden");
  dom.btnVaultTop.classList.add("hidden");
  dom.guestBanner.classList.add("hidden");
  dom.backupBanner.classList.add("hidden");

  showFeedback(dom.gateGlobalFeedback, initialError, initialError ? "error" : "");
  loadGateInfoAndPlaza();
  syncGatePanelFromHash();
  if (window.location.pathname === "/") countEvent("page_view");
}

function ensureTurnstileLoaded() {
  if (window.turnstile && typeof window.turnstile.render === "function") {
    return Promise.resolve(window.turnstile);
  }
  if (turnstileScriptPromise) return turnstileScriptPromise;
  turnstileScriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-tcq-turnstile="1"]');
    if (existing) {
      existing.addEventListener("load", () => resolve(window.turnstile));
      existing.addEventListener("error", () => reject(new Error("Turnstile 載入失敗")));
      return;
    }
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.dataset.tcqTurnstile = "1";
    script.onload = () => resolve(window.turnstile);
    script.onerror = () => {
      turnstileScriptPromise = null;
      reject(new Error("Turnstile 載入失敗"));
    };
    document.head.appendChild(script);
  });
  return turnstileScriptPromise;
}

async function mountTurnstileWidget(containerEl, siteKey, onToken) {
  if (!containerEl || !siteKey) return null;
  try {
    const ts = await ensureTurnstileLoaded();
    if (!ts || typeof ts.render !== "function") return null;
    containerEl.innerHTML = "";
    containerEl.classList.remove("hidden");
    const theme = ["latte", "mist", "retro"].includes(dom.html.getAttribute("data-theme") || "")
      ? "light"
      : "dark";
    return ts.render(containerEl, {
      sitekey: siteKey,
      theme,
      callback: (token) => onToken(String(token || "")),
      "expired-callback": () => onToken(""),
      "error-callback": () => onToken("")
    });
  } catch {
    return null;
  }
}

function syncClaimDoorplatePreview(rawVal) {
  const clean = String(rawVal || "").replace(/\D/g, "").slice(0, 3);
  if (dom.heroUin && dom.heroUin.value !== clean) {
    dom.heroUin.value = clean;
  }
  if (dom.regUin && dom.regUin.value !== clean) {
    dom.regUin.value = clean;
  }
  if (dom.btnSubmitRegister && !dom.btnSubmitRegister.disabled) {
    dom.btnSubmitRegister.textContent = clean.length === 3 ? `領 #${clean}` : "領號碼";
  }
}

async function checkHeroAndFormUin(rawVal) {
  const v = String(rawVal || "").replace(/\D/g, "").slice(0, 3);
  syncClaimDoorplatePreview(v);

  if (dom.heroUinState) dom.heroUinState.className = "d-state";
  if (dom.btnHeroGo) {
    dom.btnHeroGo.textContent = "領這個號碼";
    dom.btnHeroGo.setAttribute("href", "#get");
    delete dom.btnHeroGo.dataset.takenUin;
  }

  if (v.length < 3) {
    heroUinCheckSeq++;
    if (dom.heroUinState) dom.heroUinState.textContent = "改成你想要的三個數字";
    return;
  }
  if (Number(v) < 100) {
    heroUinCheckSeq++;
    if (dom.heroUinState) dom.heroUinState.textContent = "0 開頭的號碼保留中，從 100 開始挑";
    return;
  }

  const seq = ++heroUinCheckSeq;
  try {
    const res = await apiFetch(`/api/check-uin/${encodeURIComponent(v)}`);
    if (seq !== heroUinCheckSeq) return;
    if (res.available) {
      if (dom.heroUinState) {
        dom.heroUinState.textContent = `#${v} 還沒有人領`;
        dom.heroUinState.classList.add("free");
      }
      if (dom.regUinHint) {
        dom.regUinHint.textContent = `#${v} 還沒有人領`;
        dom.regUinHint.classList.add("hidden");
      }
    } else {
      if (dom.heroUinState) {
        dom.heroUinState.textContent = `#${v} 已經有人了`;
        dom.heroUinState.classList.add("taken");
      }
      if (dom.btnHeroGo) {
        dom.btnHeroGo.textContent = `跟 #${v} 聊`;
        dom.btnHeroGo.setAttribute("href", `/${v}`);
        dom.btnHeroGo.dataset.takenUin = v;
      }
      if (dom.regUinHint) {
        dom.regUinHint.textContent = `#${v} 已經有人了，請換一個號碼`;
        dom.regUinHint.style.color = "var(--d-amber, #a86400)";
        dom.regUinHint.classList.remove("hidden");
      }
    }
  } catch {
    if (seq === heroUinCheckSeq && dom.heroUinState) {
      dom.heroUinState.textContent = "現在查不到，等一下再試";
    }
  }
}

function syncInviteRequirementCopy(requireInvite) {
  if (!dom.regInviteLabel || !dom.regInvite) return;
  if (requireInvite) {
    dom.regInviteLabel.textContent = "邀請碼（必填，目前採邀請制入籍）";
    dom.regInvite.placeholder = "請輸入有效邀請碼（例如 TCQ-XXXX-YYYY）";
    if (dom.regInviteFold) dom.regInviteFold.classList.remove("hidden");
    if (dom.btnToggleInviteField) dom.btnToggleInviteField.setAttribute("aria-expanded", "true");
  } else {
    dom.regInviteLabel.textContent = "邀請碼（選填，目前開放自由加入）";
    dom.regInvite.placeholder = "例如 TCQ-XXXX-YYYY";
  }
}

function drawLocalRandomThreeDigitUin() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  // Pick uniformly from 103..999 so known early system UINs (100, 101, 102) are skipped locally
  return String(103 + (arr[0] % 897));
}

async function loadGateInfoAndPlaza() {
  // Always draw a fresh random 3-digit UIN on entry; verify availability and re-draw from server if taken
  (async () => {
    const candidate = drawLocalRandomThreeDigitUin();
    syncClaimDoorplatePreview(candidate);
    try {
      const checkRes = await apiFetch(`/api/check-uin/${encodeURIComponent(candidate)}`);
      if (checkRes.available) {
        await checkHeroAndFormUin(candidate);
        return;
      }
    } catch {
      // Fall through to server suggestion
    }
    await suggestRandomUinToField(dom.regUin, dom.regUinHint);
  })();

  try {
    const info = await apiFetch("/api/info");
    serverInfo = info;
    if (dom.gdriveRestoreClientIdWrap) {
      const hasCid = Boolean(resolveGoogleClientId());
      dom.gdriveRestoreClientIdWrap.classList.toggle("hidden", hasCid);
      if (dom.gdriveRestoreClientId && !dom.gdriveRestoreClientId.value) {
        dom.gdriveRestoreClientId.value = getStoredCustomClientId();
      }
    }
    dom.bootstrapBox.classList.toggle("hidden", !info.bootstrapAvailable);
    syncInviteRequirementCopy(Boolean(info.requireInvite));

    if (info.turnstileSiteKey && dom.turnstileContainer) {
      if (regTurnstileWidgetId === null) {
        regTurnstileToken = "";
        regTurnstileWidgetId = await mountTurnstileWidget(
          dom.turnstileContainer,
          info.turnstileSiteKey,
          (t) => {
            regTurnstileToken = t;
          }
        );
      }
    } else if (dom.turnstileContainer) {
      dom.turnstileContainer.classList.add("hidden");
    }
  } catch {
    // Ignore transient /api/info network failures
  }
}

async function suggestRandomUinToField(inputEl, hintEl = null) {
  if (!inputEl) return null;
  try {
    const res = await apiFetch("/api/suggest-uin");
    if (res.uin) {
      inputEl.value = String(res.uin);
      if (inputEl === dom.regUin) {
        syncClaimDoorplatePreview(res.uin);
        checkHeroAndFormUin(res.uin);
      } else if (hintEl) {
        hintEl.textContent = `已挑出空號 #${res.uin}（100–999 剩餘 ${res.availableCount} 組可選）`;
        hintEl.style.color = "var(--success)";
      }
      return String(res.uin);
    }
  } catch (err) {
    if (hintEl) {
      hintEl.textContent = err.message || "無法取得隨機門牌，請手動輸入 100–999";
      hintEl.style.color = "var(--danger)";
      hintEl.classList.remove("hidden");
    }
  }
  return null;
}

async function checkCandidateUinInline(rawVal, hintEl) {
  if (!hintEl) return;
  const val = String(rawVal || "").replace(/^#/, "").trim();
  if (!val) {
    hintEl.textContent = "請輸入 100 至 999 之間的 3 位數號碼，或點選隨機換號。";
    hintEl.style.color = "var(--text-muted)";
    return;
  }
  if (!/^\d{1,3}$/.test(val)) {
    hintEl.textContent = "自由選號限定在 100 至 999 之間（0–99 為保留號段）。";
    hintEl.style.color = "var(--danger)";
    return;
  }
  try {
    const res = await apiFetch(`/api/check-uin/${encodeURIComponent(val)}`);
    hintEl.textContent = res.reason || (res.available ? `門牌 #${val} 可使用` : `門牌 #${val} 已被領取`);
    hintEl.style.color = res.available ? "var(--success)" : "var(--danger)";
  } catch {
    // Ignore transient network check failure
  }
}

async function handleBootstrap() {
  dom.btnRunBootstrap.disabled = true;
  dom.btnRunBootstrap.textContent = "初始化中...";
  try {
    const res = await apiFetch("/api/bootstrap", { method: "POST", body: {} });
    const list = res.genesisInvites || [];
    dom.genesisList.innerHTML = "";
    dom.genesisList.classList.remove("hidden");

    if (list.length > 0) {
      dom.regInvite.value = list[0].code;
    }

    for (const item of list) {
      const row = document.createElement("div");
      row.className = "genesis-item";
      const label = item.reservedUin ? `保留門牌 #${item.reservedUin}` : "一般公民號";
      row.innerHTML = `
        <div>
          <span class="mono" style="font-weight:600;">${escapeHtml(item.code)}</span>
          <span class="field-hint" style="margin-left:8px;">${escapeHtml(label)}</span>
        </div>
        <button type="button" class="btn btn-sm">填入</button>
      `;
      row.querySelector("button").addEventListener("click", () => {
        dom.regInvite.value = item.code;
        dom.regInvite.focus();
      });
      dom.genesisList.appendChild(row);
    }

    showToast("創世邀請碼已建立並自動填入第一組", { variant: "success" });
    dom.btnRunBootstrap.textContent = "已初始化";
  } catch (err) {
    dom.btnRunBootstrap.disabled = false;
    dom.btnRunBootstrap.textContent = "初始化創世邀請碼";
    showFeedback(dom.regFeedback, err.message, "error");
  }
}

async function handleRegisterSubmit(e) {
  e.preventDefault();
  const desiredUin = (dom.regUin?.value || "").replace(/^#/, "").trim();
  const inviteCode = (dom.regInvite?.value || "").trim().toUpperCase();
  const nick = sanitizeNick(dom.regNick.value);

  if (!/^[1-9]\d{2}$/.test(desiredUin) && !inviteCode) {
    showFeedback(
      dom.regFeedback,
      /^(0|[1-9]\d?)$/.test(desiredUin)
        ? "門牌 0–99 為保留號段，自由加入請選擇 100 至 999（或於下方填入專屬保留邀請碼）。"
        : "請輸入 100 至 999 之間的 3 位數門牌號碼，或點選隨機換號。",
      "error"
    );
    return;
  }

  dom.btnSubmitRegister.disabled = true;
  dom.btnSubmitRegister.textContent = "正在取得安全挑戰...";
  showFeedback(dom.regFeedback, "");

  try {
    const chUrl = inviteCode ? "/api/reg-challenge?invite=1" : "/api/reg-challenge";
    const ch = await apiFetch(chUrl);
    syncInviteRequirementCopy(Boolean(ch.requireInvite));

    if (ch.requireInvite && !inviteCode) {
      showFeedback(dom.regFeedback, "目前採邀請制入籍，請輸入有效的邀請碼。", "error");
      return;
    }

    if (ch.turnstileSiteKey && !inviteCode && !regTurnstileToken) {
      if (regTurnstileWidgetId === null && dom.turnstileContainer) {
        regTurnstileWidgetId = await mountTurnstileWidget(
          dom.turnstileContainer,
          ch.turnstileSiteKey,
          (t) => {
            regTurnstileToken = t;
          }
        );
      }
      showFeedback(dom.regFeedback, "請先完成下方真人安全驗證再送出。", "error");
      return;
    }

    dom.btnSubmitRegister.textContent = "正在計算安全工作量證明...";
    await new Promise((r) => setTimeout(r, 20));
    const powNonce = await solvePow(ch.challenge, Number(ch.difficulty) || 16);

    dom.btnSubmitRegister.textContent = "正在產生金鑰與領取門牌...";
    const bundle = await generateIdentityBundle();
    const proofText = `register:${desiredUin}:${inviteCode}:${ch.challenge}:${bundle.signPub}:${bundle.encPub}`;
    const proofSig = await signText(proofText, bundle.signPrivJwk);

    const res = await apiFetch("/api/register", {
      method: "POST",
      body: {
        desiredUin,
        inviteCode,
        powChallenge: ch.challenge,
        powNonce,
        turnstileToken: regTurnstileToken,
        signPub: bundle.signPub,
        encPub: bundle.encPub,
        proofSig,
        isBot: false,
        publicProfile: null
      }
    });

    const { signPrivKey, encPrivKey } = await importNonExtractableIdentity(
      bundle.signPrivJwk,
      bundle.encPrivJwk
    );

    const assignedUin = String(res.uin);
    state = createEmptyState();
    state.identity = {
      id: assignedUin,
      isGuest: false,
      signPub: bundle.signPub,
      encPub: bundle.encPub,
      signPrivKey,
      encPrivKey
    };
    state.profile.nick = nick || `公民 ${assignedUin}`;
    state.presence.plazaNick = state.profile.nick;
    state.invites = (res.newInvites || []).map((code) => ({
      code,
      used: false,
      giftedTo: null,
      createdAt: Date.now()
    }));
    state.inviteClaimEligibleAt = res.inviteClaimEligibleAt || null;

    ephemeralBackupJwks = {
      id: assignedUin,
      signPrivJwk: bundle.signPrivJwk,
      encPrivJwk: bundle.encPrivJwk
    };

    markBackupNeeded();
    await persistState({ mergeDisk: false });
    if (window.location.pathname !== "/") {
      window.history.replaceState({}, "", "/");
    }

    enterWorkspaceView();
    connectWebSocket();
    openPostRegisterDrawer(assignedUin);
  } catch (err) {
    showFeedback(dom.regFeedback, err.message, "error");
    if (dom.regUinHint && String(err.message || "").includes("已被領取")) {
      dom.regUinHint.textContent = err.message;
      dom.regUinHint.style.color = "var(--danger)";
    }
  } finally {
    if (regTurnstileWidgetId !== null && window.turnstile?.reset) {
      try {
        window.turnstile.reset(regTurnstileWidgetId);
      } catch {
        // Ignore
      }
      regTurnstileToken = "";
    }
    dom.btnSubmitRegister.disabled = false;
    syncClaimDoorplatePreview(dom.regUin?.value || "");
  }
}

async function verifyAndCommitRestoredVault(decrypted, { requireConfirmIfExisting = true, onNeedConfirm = null } = {}) {
  if (!decrypted?.identity?.id || !decrypted?.identity?.signPrivJwk || !decrypted?.identity?.encPrivJwk) {
    throw new Error("備份檔內容缺少完整身分金鑰。");
  }

  const normalized = normalizeLoadedState(decrypted);
  const targetId = String(normalized.identity.id);
  const restoredSignPub = normalized.identity.signPub || normalized.identity.signPrivJwk.x;

  // Verify restored public key matches server account directory BEFORE overwriting local state (Fix #15)
  const lookup = await apiFetch(`/api/lookup/${encodeURIComponent(targetId)}`);
  if (!lookup.account || lookup.account.signPub !== restoredSignPub) {
    throw new Error(`此備份檔中的金鑰與伺服器門牌 #${targetId} 的公鑰紀錄不符，已拒絕還原。`);
  }

  const existingSaved = await dbGet(DB_KEY_CITIZEN);
  const hasExistingCitizen = Boolean(
    (state.identity && !state.identity.isGuest) ||
    (existingSaved?.identity && !existingSaved.identity.isGuest)
  );
  if (requireConfirmIfExisting && hasExistingCitizen && typeof onNeedConfirm === "function") {
    const existingId = state.identity?.id || existingSaved?.identity?.id || "";
    onNeedConfirm(existingId, targetId, normalized);
    return false;
  }

  const { signPrivKey, encPrivKey } = await importNonExtractableIdentity(
    normalized.identity.signPrivJwk,
    normalized.identity.encPrivJwk
  );

  normalized.identity = {
    id: targetId,
    isGuest: false,
    signPub: restoredSignPub,
    encPub: normalized.identity.encPub || normalized.identity.encPrivJwk.x,
    signPrivKey,
    encPrivKey
  };

  normalized.backup = { neededAt: 0, doneAt: Date.now() };
  disconnectWebSocket();
  closeAllP2P();
  removedInThisTab.clear();
  unblockedInThisTab.clear();
  composerDrafts.clear();
  state = normalized;
  await persistState({ mergeDisk: false, skipCloudPush: true });
  await loadGdriveSyncConfigForCurrentUin();

  if (window.location.pathname !== "/") {
    window.history.replaceState({}, "", "/");
  }

  closeDrawer();
  enterWorkspaceView();
  connectWebSocket();
  await refreshAllContactsFromDirectory();
  showToast(`已驗證並還原門牌 #${state.identity.id} 與本機通訊資料`, { variant: "success" });
  return true;
}

async function handleRestoreSubmit(e) {
  e.preventDefault();
  const file = dom.restoreFile.files?.[0];
  const passphrase = dom.restorePassphrase.value;
  if (!file) {
    showFeedback(dom.restoreFeedback, "請先選擇備份檔（.tcqkey）。", "error");
    return;
  }
  if (!passphrase) {
    showFeedback(dom.restoreFeedback, "請輸入備份檔密碼。", "error");
    return;
  }

  dom.btnSubmitRestore.disabled = true;
  dom.btnSubmitRestore.textContent = "正在解密並驗證備份檔...";
  showFeedback(dom.restoreFeedback, "");

  try {
    const rawText = await file.text();
    const parsed = JSON.parse(rawText);
    const decrypted = await decryptRescueVault(parsed, passphrase);

    await verifyAndCommitRestoredVault(decrypted, {
      requireConfirmIfExisting: true,
      onNeedConfirm: (existingId, targetId) => {
        dom.restoreFeedback.className = "inline-feedback error";
        dom.restoreFeedback.innerHTML = "";
        const msgDiv = document.createElement("div");
        msgDiv.style.marginBottom = "8px";
        msgDiv.textContent = `偵測到本機已有門牌 #${existingId}，確定覆寫並還原為門牌 #${targetId}？`;
        const btnRow = document.createElement("div");
        btnRow.style.display = "flex";
        btnRow.style.gap = "8px";
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "btn btn-danger btn-sm";
        confirmBtn.textContent = "確認覆寫還原";
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-sm";
        cancelBtn.textContent = "取消";
        confirmBtn.addEventListener("click", async () => {
          confirmBtn.disabled = true;
          try {
            await verifyAndCommitRestoredVault(decrypted, { requireConfirmIfExisting: false });
          } catch (err2) {
            showFeedback(dom.restoreFeedback, err2.message || "備份檔還原失敗。", "error");
          }
        });
        cancelBtn.addEventListener("click", () => showFeedback(dom.restoreFeedback, ""));
        btnRow.appendChild(confirmBtn);
        btnRow.appendChild(cancelBtn);
        dom.restoreFeedback.appendChild(msgDiv);
        dom.restoreFeedback.appendChild(btnRow);
      }
    });
  } catch (err) {
    showFeedback(dom.restoreFeedback, err.message || "備份檔解密失敗。", "error");
  } finally {
    dom.btnSubmitRestore.disabled = false;
    dom.btnSubmitRestore.textContent = "用備份檔登入";
  }
}

/* ==========================================================================
   Instant Guest Mode (/<uin>)
   ========================================================================== */

function postToEmbedHost(event, data = {}) {
  if (window.parent === window) return;
  const hosts = (document.querySelector('meta[name="tcq-embed-hosts"]')?.content || "").split(" ").filter(Boolean);
  for (const origin of hosts) {
    try {
      window.parent.postMessage({ type: "tcq-embed", uin: EMBED_UIN, event, ...data }, origin);
    } catch {
      // 不是這個來源就略過
    }
  }
}

let embedOpen = false;
let embedReplyTimer = null;
let embedPendingText = "";

function recentEmbedQuestions() {
  return (state.chats[EMBED_UIN] || []).filter((m) => m.dir === "out" && m.text).slice(-3).map((m) => m.text.slice(0, 500));
}

function embedMeta() {
  return { lang: embedLang, ...(embedLink ? { link: embedLink } : {}) };
}

/** 讓客服端知道這個視窗還開著，才會把真人回覆補送過來 */
function sendEmbedHello() {
  if (!embedOpen || document.hidden || !wsAuthed) return;
  sendSealedPacket(EMBED_UIN, { kind: "embed-hello", body: embedMeta(), ephemeral: true }).catch(() => {});
}

function onEmbedPresence() {
  const online = isPeerOnline(EMBED_UIN);
  postToEmbedHost(online ? "ready" : "offline");
  if (online) sendEmbedHello();
}

function clearEmbedReplyTimer() {
  clearTimeout(embedReplyTimer);
  embedReplyTimer = null;
}

/** 太久沒有回音就請外層網站換備用客服，並把沒回到的問題帶過去 */
function armEmbedReplyTimer(text) {
  clearEmbedReplyTimer();
  embedPendingText = text;
  embedReplyTimer = setTimeout(() => postToEmbedHost("stalled", { text }), EMBED_REPLY_TIMEOUT_MS);
}

function renderEmbedGreeting(timeline, showChips) {
  const copy = embedText();
  if (!copy) return;
  const row = buildMessageElement({ id: "embed-greeting", dir: "in", kind: "note", text: copy.greeting, ts: Date.now() }, EMBED_UIN);
  row.querySelector(".msg-meta")?.remove();
  if (showChips) {
    const wrap = document.createElement("div");
    wrap.className = "action-chips";
    for (const q of (EMBED_QUERY.get("audience") === "partner" && copy.partnerChips) || copy.chips) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "action-chip";
      chip.textContent = q;
      chip.addEventListener("click", () => sendChatMessage(q, "note"));
      wrap.appendChild(chip);
    }
    row.appendChild(wrap);
  }
  timeline.appendChild(row);
}

/** 套用目前語言的固定文字；已經講過的對話不翻譯 */
function applyEmbedLang() {
  const ui = embedUi();
  document.documentElement.lang = ui.html;
  dom.composerInput.placeholder = embedText()?.placeholder || "";
  dom.composerInput.setAttribute("aria-label", dom.composerInput.placeholder);
  dom.btnSendNote.textContent = ui.send;
  dom.btnSendNote.title = ui.send;
  $("btn-embed-human").textContent = ui.human;
  $("btn-embed-close").setAttribute("aria-label", ui.close);
  for (const b of document.querySelectorAll("[data-embed-lang]")) {
    b.setAttribute("aria-pressed", String(b.dataset.embedLang === embedLang));
  }
}

function setEmbedLang(lang) {
  if (!EMBED_LANGS.includes(lang) || lang === embedLang) return;
  embedLang = lang;
  applyEmbedLang();
  renderChatHeader();
  renderChatTimeline();
  sendEmbedHello();
}

/** 外層網站交過來的舊對話：只在這個視窗還沒聊過時放進來 */
async function importEmbedHistory(history) {
  if (!Array.isArray(history) || !history.length || state.chats[EMBED_UIN]?.length) return;
  state.chats[EMBED_UIN] = history.slice(-20).map((m, i) => ({
    id: `host-${i}`,
    dir: m?.role === "user" ? "out" : "in",
    kind: "note",
    text: String(m?.content || "").slice(0, 4000),
    noTime: true,
    locked: true
  })).filter((m) => m.text);
  await persistState();
  renderChatTimeline();
}

async function startEmbedMode() {
  document.querySelector(".chat-peer-title").prepend(dom.chatPeerLamp);
  const tcqLink = $("embed-tcq-link");
  tcqLink.href = `https://tcq.tw/${EMBED_UIN}`;
  tcqLink.textContent = `#${EMBED_UIN} TCQ.tw`;
  applyEmbedLang();
  dom.composerInput.maxLength = 500;
  for (const b of document.querySelectorAll("[data-embed-lang]")) {
    b.addEventListener("click", () => {
      setEmbedLang(b.dataset.embedLang);
      postToEmbedHost("lang", { lang: embedLang });
    });
  }

  const humanBtn = $("btn-embed-human");
  let confirmTimer = null;
  const resetHuman = () => {
    clearTimeout(confirmTimer);
    confirmTimer = null;
    humanBtn.textContent = embedUi().human;
  };
  humanBtn.addEventListener("click", () => {
    if (!confirmTimer) {
      humanBtn.textContent = embedUi().confirm;
      confirmTimer = setTimeout(resetHuman, 4000);
      return;
    }
    resetHuman();
    sendChatMessage(embedUi().humanText, "note");
  });
  $("btn-embed-close").addEventListener("click", () => postToEmbedHost("close"));
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") postToEmbedHost("close");
  });

  const allowed = (document.querySelector('meta[name="tcq-embed-hosts"]')?.content || "").split(" ");
  window.addEventListener("message", (e) => {
    if (e.source !== window.parent || !allowed.includes(e.origin) || e.data?.type !== "tcq-host") return;
    if (e.data.event === "open") {
      embedOpen = true;
      const link = e.data.link;
      if (Number.isInteger(link?.id) && typeof link.token === "string") {
        embedLink = { id: link.id, token: link.token.slice(0, 64), since: Number(link.since) || 0 };
      }
      setEmbedLang(e.data.lang);
      importEmbedHistory(e.data.history);
      sendEmbedHello();
      dom.chatTimeline.scrollTop = dom.chatTimeline.scrollHeight;
    } else if (e.data.event === "close") {
      embedOpen = false;
    } else if (e.data.event === "fill") {
      dom.composerInput.value = String(e.data.text || "").slice(0, 500);
      autoResizeTextarea();
      dom.composerInput.focus();
    }
  });
  setInterval(sendEmbedHello, 30 * 1000);
  document.addEventListener("visibilitychange", sendEmbedHello);

  await enterInstantGuestMode(EMBED_UIN);
  postToEmbedHost("loaded");
}

async function enterInstantGuestMode(targetUin) {
  const rawUin = String(targetUin || "").trim();
  const cleanUin = LEGACY_UIN_MAP[rawUin] || rawUin;
  if (!/^\d{1,9}$/.test(cleanUin)) {
    showGateView("門牌號碼格式不正確，請輸入有效的數字門牌（如 100–999）。");
    return;
  }

  let targetAccount = null;
  try {
    const res = await apiFetch(`/api/lookup/${encodeURIComponent(cleanUin)}`);
    targetAccount = res.account;
  } catch (err) {
    showGateView(`無法連線至門牌 #${cleanUin}：${err.message}`);
    return;
  }

  // Reuse active guest session for this targetUin ONLY if guest ID matches deterministic hash (Fix #7)
  let restoredGuest = null;
  try {
    const raw = EMBED_UIN ? localStorage.getItem(EMBED_GUEST_KEY) : sessionStorage.getItem(SS_GUEST_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.identity?.isGuest && parsed.identity.targetUin === cleanUin && parsed.identity.signPub) {
        const expectedGuestId = await deriveGuestIdFromSignPub(parsed.identity.signPub);
        if (parsed.identity.id === expectedGuestId) {
          restoredGuest = normalizeLoadedState(parsed);
        }
      }
    }
  } catch {
    restoredGuest = null;
  }

  if (restoredGuest) {
    state = restoredGuest;
  } else {
    const bundle = await generateIdentityBundle();
    const guestId = await deriveGuestIdFromSignPub(bundle.signPub);
    state = createEmptyState();
    state.identity = {
      id: guestId,
      isGuest: true,
      targetUin: cleanUin,
      signPub: bundle.signPub,
      encPub: bundle.encPub,
      signPrivJwk: bundle.signPrivJwk,
      encPrivJwk: bundle.encPrivJwk
    };
    state.profile.nick = `訪客 ${guestId.slice(2, 6)}`;
  }

  await upsertContactFromAccount(targetAccount, targetAccount.isBot ? "bot" : "other");
  presenceMap.set(cleanUin, {
    status: targetAccount.status || "offline",
    statusText: targetAccount.statusText || "",
    vipDirect: false
  });

  await persistState();
  enterWorkspaceView();
  selectPeerChat(cleanUin);
  connectWebSocket();
}

async function upgradeGuestWithInvite(
  inviteCode = "",
  feedbackEl = null,
  desiredUin = "",
  turnstileToken = "",
  statusBtn = null
) {
  const code = String(inviteCode || "").trim().toUpperCase();
  const cleanDesired = String(desiredUin || "").replace(/^#/, "").trim();
  if (cleanDesired && !/^[1-9]\d{2}$/.test(cleanDesired) && !code) {
    showFeedback(feedbackEl, "自由選號請輸入 100 至 999 之間的門牌號碼（0–99 為保留號段）。", "error");
    return false;
  }
  if (!state.identity?.isGuest) {
    return false;
  }

  try {
    const { signPub, encPub, signPrivJwk, encPrivJwk } = state.identity;
    const expectedGuestId = await deriveGuestIdFromSignPub(signPub);
    if (state.identity.id !== expectedGuestId) {
      throw new Error("訪客身分雜湊驗證異常，請重新整理頁面後再試。");
    }

    const chUrl = code ? "/api/reg-challenge?invite=1" : "/api/reg-challenge";
    const ch = await apiFetch(chUrl);
    if (ch.requireInvite && !code) {
      showFeedback(feedbackEl, "目前採邀請制入籍，請輸入有效的邀請碼。", "error");
      return false;
    }
    if (ch.turnstileSiteKey && !code && !turnstileToken) {
      showFeedback(feedbackEl, "請先完成下方真人安全驗證再送出。", "error");
      return false;
    }

    if (statusBtn) statusBtn.textContent = "正在計算安全工作量證明...";
    await new Promise((r) => setTimeout(r, 20));
    const powNonce = await solvePow(ch.challenge, Number(ch.difficulty) || 16);

    if (statusBtn) statusBtn.textContent = "正在簽章並升級正式門牌...";
    const proofText = `register:${cleanDesired}:${code}:${ch.challenge}:${signPub}:${encPub}`;
    const proofSig = await signText(proofText, signPrivJwk);

    const res = await apiFetch("/api/register", {
      method: "POST",
      body: {
        desiredUin: cleanDesired,
        inviteCode: code,
        powChallenge: ch.challenge,
        powNonce,
        turnstileToken,
        signPub,
        encPub,
        proofSig,
        isBot: false,
        publicProfile: null
      }
    });

    const { signPrivKey, encPrivKey } = await importNonExtractableIdentity(signPrivJwk, encPrivJwk);

    // Upgrade identity in-place while preserving ALL contacts & chats, and lock private keys as non-extractable!
    const newUin = String(res.uin);
    state.identity = {
      id: newUin,
      isGuest: false,
      signPub,
      encPub,
      signPrivKey,
      encPrivKey
    };

    if (!state.profile.nick || state.profile.nick.startsWith("訪客 ")) {
      state.profile.nick = `公民 ${newUin}`;
    }
    state.presence.plazaNick = state.profile.nick;

    const minted = (res.newInvites || []).map((c) => ({
      code: c,
      used: false,
      giftedTo: null,
      createdAt: Date.now()
    }));
    state.invites = [...minted, ...(state.invites || [])];
    if (res.inviteClaimEligibleAt) {
      state.inviteClaimEligibleAt = res.inviteClaimEligibleAt;
    }

    ephemeralBackupJwks = {
      id: newUin,
      signPrivJwk,
      encPrivJwk
    };

    try {
      sessionStorage.removeItem(SS_GUEST_KEY);
    } catch {
      // Ignore
    }
    markBackupNeeded();
    await persistState();

    if (window.location.pathname !== "/") {
      window.history.replaceState({}, "", "/");
    }

    // Reconnect WS as permanent Citizen
    disconnectWebSocket();
    enterWorkspaceView();
    if (activePeerUin) {
      selectPeerChat(activePeerUin);
    }
    connectWebSocket();

    showToast(`已升級為正式公民門牌 #${newUin}，原本的對話紀錄已完整保留`, { variant: "success" });
    openPostRegisterDrawer(newUin);
    return true;
  } catch (err) {
    showFeedback(feedbackEl, err.message || "升級失敗，請檢查邀請碼。", "error");
    showToast(err.message || "升級失敗", { variant: "error" });
    return false;
  }
}

/* ==========================================================================
   Workspace Rendering & Navigation
   ========================================================================== */

function enterWorkspaceView() {
  endHomePeek();
  const isGuest = Boolean(state.identity?.isGuest);

  dom.gateView.classList.add("hidden");
  setGatePanelOpen(false);
  clearGatePanelHash();
  if (dom.topbar) dom.topbar.classList.remove("hidden");
  dom.workspace.classList.remove("hidden");
  dom.wsPill.classList.remove("hidden");

  dom.primaryNav.classList.toggle("hidden", isGuest);
  dom.btnInvitesTop.classList.toggle("hidden", isGuest);
  dom.btnVaultTop.classList.toggle("hidden", isGuest);
  dom.guestBanner.classList.toggle("hidden", !isGuest);
  renderBackupBanner();

  if (isGuest) {
    dom.guestBannerText.textContent = `臨時訪客模式（${state.identity.id}）· 臨時訪客訊息僅於對方在線時即時轉發，不在線時不會保留；若需離線信箱留言，請點選右側按鈕免費領取正式門牌。`;
    dom.selfStatusRow.classList.add("hidden");
    dom.addContactBar.classList.add("hidden");
    dom.btnCopyMyLink.classList.add("hidden");
    dom.btnRosterVault.classList.add("hidden");
    dom.btnRosterInvites.classList.add("hidden");
    dom.btnGiftInvite.classList.add("hidden");
  } else {
    dom.selfStatusRow.classList.remove("hidden");
    dom.addContactBar.classList.remove("hidden");
    dom.btnCopyMyLink.classList.remove("hidden");
    dom.btnRosterVault.classList.remove("hidden");
    dom.btnRosterInvites.classList.remove("hidden");
    dom.btnGiftInvite.classList.remove("hidden");
  }

  renderSelfCard();
  renderInviteCount();
  renderRoster();
  switchNav(currentNav === "plaza" && !isGuest ? "plaza" : "chat");
}

function renderSelfCard() {
  if (!state.identity) return;
  dom.selfUinBadge.textContent = getUinLabel(state.identity.id);
  dom.selfNickInput.value = state.profile.nick || "";
  dom.selfStatusSelect.value = state.presence.status || "online";
  dom.selfStatusLamp.setAttribute("data-status", state.presence.status || "online");
  dom.selfStatusText.value = state.presence.statusText || "";
  dom.vipInvisibleHint.classList.toggle("hidden", state.presence.status !== "invisible" || state.identity.isGuest);

  // Sync Plaza controls
  dom.plazaNickInput.value = state.presence.plazaNick || state.profile.nick || "";
  dom.plazaTagsInput.value = (state.presence.plazaTags || []).join(", ");
  const antennaOn = Boolean(state.presence.plazaVisible && state.presence.status === "chat");
  dom.btnPlazaAntennaToggle.classList.toggle("on", antennaOn);
  dom.btnPlazaAntennaToggle.setAttribute("aria-pressed", String(antennaOn));
  dom.btnPlazaAntennaToggle.textContent = antennaOn ? "天線開啟（想聊天）" : "天線關閉";

  const pp = state.profile.publicProfile;
  if (pp) {
    dom.profileNickInput.value = pp.nick || "";
    dom.profileBioInput.value = pp.bio || "";
    dom.profileTagsInput.value = (pp.tags || []).join(", ");
  }
}

function renderInviteCount() {
  const unused = getUnusedInvites().length;
  dom.topInviteCount.textContent = String(unused);
}

function switchNav(nav) {
  currentNav = nav;
  for (const btn of dom.primaryNav.querySelectorAll(".nav-tab")) {
    btn.classList.toggle("on", btn.dataset.nav === nav);
  }

  if (nav === "plaza") {
    mobileStageOpen = true;
    dom.workspace.classList.add("mobile-stage-open");
    dom.emptyStage.classList.add("hidden");
    dom.chatView.classList.add("hidden");
    dom.plazaView.classList.remove("hidden");
    refreshPlazaView();
  } else {
    dom.plazaView.classList.add("hidden");
    if (hasChat(activePeerUin)) {
      dom.emptyStage.classList.add("hidden");
      dom.chatView.classList.remove("hidden");
    } else {
      dom.chatView.classList.add("hidden");
      dom.emptyStage.classList.remove("hidden");
    }
    dom.workspace.classList.toggle("mobile-stage-open", mobileStageOpen && Boolean(activePeerUin));
  }
}

function updateWsIndicator(connected, authed) {
  wsConnected = connected;
  wsAuthed = authed;
  if (authed) {
    dom.wsLamp.setAttribute("data-status", state.presence.status === "invisible" ? "invisible" : "online");
    dom.wsLabel.textContent = "已連線";
  } else if (connected) {
    dom.wsLamp.setAttribute("data-status", "away");
    dom.wsLabel.textContent = "驗證中";
  } else {
    dom.wsLamp.setAttribute("data-status", "offline");
    dom.wsLabel.textContent = "重連中";
  }
}

/* ==========================================================================
   Roster & 4 Collapsible Tier Drawers
   ========================================================================== */

async function upsertContactFromAccount(account, preferredTier = null) {
  const uin = String(account.uin);
  const existing = state.contacts[uin];
  const tier = existing?.tier || preferredTier || (account.isBot ? "bot" : "other");

  let finalSignPub = account.signPub;
  let finalEncPub = account.encPub;

  // 還沒加好友、但在同一個群組裡的人，以群組記住的公鑰為準
  const pinned = existing && !existing.isGuest && existing.signPub && existing.encPub ? existing : state.groupPeers[uin];
  if (pinned) {
    if (account.signPub !== pinned.signPub || account.encPub !== pinned.encPub) {
      const chainValid = await verifyRotationChain(
        uin,
        pinned.signPub,
        pinned.encPub,
        account.signPub,
        account.encPub,
        account.rotationChain
      );
      if (chainValid) {
        finalSignPub = account.signPub;
        finalEncPub = account.encPub;
        closePeerP2P(uin);
      } else {
        // Unverified key swap rejected — keep locally pinned keys
        finalSignPub = pinned.signPub;
        finalEncPub = pinned.encPub;
      }
    }
  }
  if (state.groupPeers[uin]) Object.assign(state.groupPeers[uin], { signPub: finalSignPub, encPub: finalEncPub });

  removedInThisTab.delete(uin);
  state.contacts[uin] = {
    uin,
    // 官方角色改名時跟著換
    nick: sanitizeNick((account.publicProfile?.house && account.publicProfile.nick) || existing?.nick || account.publicProfile?.nick || ""),
    signPub: finalSignPub,
    encPub: finalEncPub,
    isBot: Boolean(account.isBot),
    isGuest: false,
    tier,
    trustedWorkspace: Boolean(existing?.trustedWorkspace),
    publicProfile: account.publicProfile || existing?.publicProfile || null,
    addedAt: existing?.addedAt || Date.now(),
    ...(existing?.addedByMe ? { addedByMe: true } : {})
  };

  if (account.status) {
    const prev = presenceMap.get(uin);
    if (!prev?.vipDirect) {
      presenceMap.set(uin, {
        status: account.status,
        statusText: account.statusText || "",
        vipDirect: false
      });
    }
  }
}

async function refreshAllContactsFromDirectory() {
  const permanentUins = Object.values(state.contacts)
    .filter((c) => !c.isGuest && /^\d{1,9}$/.test(c.uin))
    .map((c) => c.uin);

  if (permanentUins.length === 0) return;

  try {
    const res = await apiFetch("/api/lookup-batch", {
      method: "POST",
      body: { uins: permanentUins }
    });
    const accounts = res.accounts || {};
    for (const [, acc] of Object.entries(accounts)) {
      if (acc) {
        await upsertContactFromAccount(acc);
      }
    }
    await persistState();
    renderRoster();
    if (activePeerUin) renderChatHeader();
  } catch {
    // Non-fatal
  }
}

async function openOrAddContactByUin(rawUin, tier = null, sendHello = true) {
  const stripped = String(rawUin || "").replace(/^#/, "").trim();
  const uin = LEGACY_UIN_MAP[stripped] || stripped;
  if (!/^\d{1,9}$/.test(uin)) {
    showFeedback(dom.addContactFeedback, "請輸入有效的數字門牌號碼（如 100–999）。", "error");
    return false;
  }
  if (state.identity && uin === state.identity.id) {
    showFeedback(dom.addContactFeedback, "無法將自己的門牌加入聯絡人。", "error");
    return false;
  }
  if (state.blockedUins?.[uin]) {
    showFeedback(dom.addContactFeedback, `門牌 #${uin} 已在封鎖名單中，請先於「備份與裝置」面板解除封鎖。`, "error");
    return false;
  }

  try {
    const res = await apiFetch(`/api/lookup/${encodeURIComponent(uin)}`);
    const account = res.account;
    await upsertContactFromAccount(account, tier || (account.isBot ? "bot" : "other"));
    state.contacts[uin].addedByMe = true;
    await persistState();
    sendWatchList();
    renderRoster();
    selectPeerChat(uin);
    showFeedback(dom.addContactFeedback, "");

    if (sendHello && !state.identity?.isGuest && (!account.isBot || state.contacts[uin]?.tier === "work")) {
      queueOrSendContactHello(uin);
      showToast(`已加入 #${uin} 並送出加密聯絡人名片`, { variant: "success" });
    }
    return true;
  } catch (err) {
    showFeedback(dom.addContactFeedback, err.message || "查無此門牌號碼。", "error");
    return false;
  }
}

async function queueOrSendContactHello(peerUin) {
  if (!peerUin || !state.identity || state.identity.isGuest) return;
  if (!ws || ws.readyState !== WebSocket.OPEN || !wsAuthed) {
    pendingContactHellos.add(peerUin);
    connectWebSocket();
    return;
  }
  pendingContactHellos.delete(peerUin);
  const isTrustedWs = Boolean(state.contacts[peerUin]?.trustedWorkspace);
  try {
    await sendSealedPacket(peerUin, {
      kind: "contact-hello",
      body: {
        nick: state.profile.nick || `公民 ${state.identity.id}`,
        statusText: state.presence.statusText || "",
        trustedWorkspace: isTrustedWs,
        ...(isTrustedWs ? { knownIds: getKnownWorkspaceMessageIds(peerUin) } : {})
      },
      ephemeral: false
    });
  } catch {
    pendingContactHellos.add(peerUin);
  }
}

function flushPendingContactHellos() {
  if (!wsAuthed || pendingContactHellos.size === 0) return;
  for (const uin of Array.from(pendingContactHellos)) {
    queueOrSendContactHello(uin);
  }
}

function renderRoster() {
  const container = dom.rosterDrawers;
  container.innerHTML = "";
  renderGroupDrawer(container);

  const grouped = { close: [], work: [], bot: [], other: [] };
  for (const contact of Object.values(state.contacts)) {
    const t = TIER_ORDER.includes(contact.tier) ? contact.tier : "other";
    grouped[t].push(contact);
  }

  for (const tier of TIER_ORDER) {
    const list = grouped[tier];
    // Sort online contacts strictly above offline darkened contacts, then by unread / UIN
    list.sort((a, b) => {
      const aOn = isPeerOnline(a.uin) ? 1 : 0;
      const bOn = isPeerOnline(b.uin) ? 1 : 0;
      if (aOn !== bOn) return bOn - aOn;
      const aUnread = unreadMap.get(a.uin) || 0;
      const bUnread = unreadMap.get(b.uin) || 0;
      if (aUnread !== bUnread) return bUnread - aUnread;
      return a.uin.localeCompare(b.uin);
    });

    const onlineCount = list.filter((c) => isPeerOnline(c.uin)).length;
    const isCollapsed = Boolean(state.collapsedTiers[tier]);

    const drawer = document.createElement("section");
    drawer.className = `tier-drawer${isCollapsed ? " collapsed" : ""}`;
    drawer.setAttribute("role", "listitem");

    const header = document.createElement("button");
    header.type = "button";
    header.className = "tier-header";
    header.setAttribute("aria-expanded", String(!isCollapsed));
    header.innerHTML = `
      <span class="tier-header-left">
        <svg class="ico ico-sm tier-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
        <span>${escapeHtml(TIER_LABELS[tier])}</span>
      </span>
      <span class="count-pill">${onlineCount}/${list.length}</span>
    `;
    header.addEventListener("click", () => {
      state.collapsedTiers[tier] = !state.collapsedTiers[tier];
      persistState();
      renderRoster();
    });

    const listEl = document.createElement("div");
    listEl.className = "tier-list";

    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "tier-empty";
      empty.textContent = "尚無聯絡人";
      listEl.appendChild(empty);
    } else {
      for (const c of list) {
        const p = getPeerPresence(c.uin);
        const online = isPeerOnline(c.uin);
        const unread = unreadMap.get(c.uin) || 0;
        const p2pOpen = p2pPeers.get(c.uin)?.dc?.readyState === "open";

        const row = document.createElement("button");
        row.type = "button";
        row.className = `contact-row${activePeerUin === c.uin ? " active" : ""}${online || isPresenceHidden(c) ? "" : " is-offline"}`;

        const statusSub = p.vipDirect
          ? p.statusText || "只對摯友亮燈"
          : online
            ? p.statusText || STATUS_LABELS[p.status] || "上線"
            : isPresenceHidden(c)
              ? "在線狀態不公開"
              : "離線";

        const dispNick = getDisplayNick(c);
        const uinLbl = getUinLabel(c.uin);

        row.innerHTML = `
          <span class="lamp" data-status="${isPresenceHidden(c) ? "private" : escapeHtml(p.status)}"></span>
          <span class="contact-info">
            <span class="contact-name-line">
              <span class="contact-nick">${escapeHtml(dispNick)}</span>
              <span class="contact-uin">${escapeHtml(uinLbl)}</span>
            </span>
            <span class="contact-sub">${escapeHtml(statusSub)}</span>
          </span>
          <span class="contact-right">
            ${p2pOpen ? `<span class="tag-chip accent">P2P</span>` : ""}
            ${c.isBot ? `<span class="tag-chip">AI</span>` : ""}
            ${unread > 0 ? `<span class="unread-pill">${unread}</span>` : ""}
          </span>
        `;
        row.addEventListener("click", () => {
          selectPeerChat(c.uin);
        });
        listEl.appendChild(row);
      }
    }

    if (tier === "other" && !state.identity?.isGuest && (state.archivedGuests || []).length > 0) {
      const archBtn = document.createElement("button");
      archBtn.type = "button";
      archBtn.className = "btn btn-sm btn-ghost";
      archBtn.style.width = "100%";
      archBtn.style.marginTop = "4px";
      archBtn.textContent = `已收納訪客匣（${state.archivedGuests.length}）`;
      archBtn.addEventListener("click", openArchivedGuestsDrawer);
      listEl.appendChild(archBtn);
    }

    drawer.appendChild(header);
    drawer.appendChild(listEl);
    container.appendChild(drawer);
  }
}

/* ==========================================================================
   Chat Window & Timeline
   ========================================================================== */

function selectPeerChat(uin) {
  if (!hasChat(uin)) return;
  const prevPeer = activePeerUin;
  if (prevPeer && prevPeer !== uin) {
    composerDrafts.set(prevPeer, dom.composerInput.value);
    clearTimeout(typingStopTimer);
    typingStopTimer = null;
    lastTypingSentAt = 0;
    if (liveTypingEnabled.get(prevPeer)) {
      sendLiveTypingSignal(prevPeer, "", false);
    }
  }

  activePeerUin = uin;
  const hadUnread = clearUnread(uin);
  if (hadUnread) {
    persistState();
    scheduleReadSync(uin);
  }
  mobileStageOpen = true;
  resetRemoveConfirm();
  resetBlockConfirm();

  switchNav("chat");
  renderRoster();
  renderChatHeader();
  renderWorkspaceChannelBar();
  renderChatTimeline();
  renderPeerLiveTyping();
  stopVoice();
  setVoiceMode(false);
  if (prevPeer !== uin || !canBurnTo(uin)) setBurnMode(false);
  dom.btnBurn.classList.toggle("hidden", !canBurnTo(uin));
  dom.btnVoiceMode.classList.toggle("hidden", !voiceSupported() || Boolean(EMBED_UIN || isGroupId(uin) || state.contacts[uin]?.isBot || state.contacts[uin]?.trustedWorkspace));
  dom.composerInput.value = composerDrafts.get(uin) || "";
  autoResizeTextarea();
  dom.composerInput.focus();

  // Attempt WebRTC P2P automatically ONLY for trusted online peers (close/work, non-invisible, non-guest)
  if (isTrustedForP2P(uin) && isPeerOnline(uin) && wsAuthed) {
    if (state.identity.id < uin) {
      maybeInitiateP2P(uin);
    }
  }
}

function renderChatHeader() {
  const group = groupOf(activePeerUin);
  dom.chatView.classList.toggle("group-chat", Boolean(group));
  dom.chatView.classList.toggle("group-locked", Boolean(group && group.me.st !== "joined"));
  if (group) return void renderGroupHeader(group);
  if (!activePeerUin || !state.contacts[activePeerUin]) return;
  const peer = state.contacts[activePeerUin];
  const p = getPeerPresence(activePeerUin);
  const p2pOpen = p2pPeers.get(activePeerUin)?.dc?.readyState === "open";

  const dispNick = getDisplayNick(peer);
  const uinLbl = getUinLabel(peer.uin);
  const hidden = isPresenceHidden(peer);
  dom.chatPeerLamp.setAttribute("data-status", hidden ? "private" : p.status);
  dom.chatPeerName.textContent = dispNick;
  dom.chatPeerUin.textContent = uinLbl;

  const label = hidden ? "在線狀態不公開，直接傳訊息試試" : STATUS_LABELS[p.status] || "離線";
  dom.chatPeerStatusText.textContent = p.statusText ? `${label} · ${p.statusText}` : label;

  dom.chatTransportBadge.textContent = p2pOpen ? "P2P 直連" : "密封加密";
  dom.chatTransportBadge.classList.toggle("p2p", p2pOpen);
  dom.composerLimitHint.textContent = p2pOpen
    ? "P2P 直連中 · 單檔上限 25 MB"
    : "密封中繼 · 單檔 512 KB（大照片自動壓縮）";

  const liveOn = Boolean(liveTypingEnabled.get(activePeerUin));
  dom.btnLiveTypingToggle.classList.toggle("on", liveOn);
  dom.btnLiveTypingToggle.setAttribute("aria-pressed", String(liveOn));

  const isGuest = Boolean(state.identity?.isGuest);
  dom.chatTierSelect.value = peer.tier || "other";
  dom.chatTierSelect.classList.toggle("hidden", isGuest);
  if (dom.btnBlockContact) dom.btnBlockContact.classList.toggle("hidden", isGuest);
  dom.btnRemoveContact.classList.toggle("hidden", isGuest);
}

function triggerKnockHeaderPulse() {
  dom.chatHeader.classList.remove("knock-pulse");
  // Force reflow to restart animation cleanly
  void dom.chatHeader.offsetWidth;
  dom.chatHeader.classList.add("knock-pulse");
}

function notifyBackgroundSignal(title, bodyText, peerUin = null) {
  const isBg = document.hidden || !document.hasFocus();
  if (!isBg) return;

  if (!document.title.startsWith("● ")) {
    document.title = `● ${document.title}`;
  }

  // Tauri Desktop Companion Window or Authorized Desktop Notification
  const isTauri = Boolean(window.__TAURI_INTERNALS__);
  if (typeof Notification === "function" && Notification.permission === "granted") {
    try {
      const n = new Notification(title, {
        body: bodyText,
        icon: "/icon-192.png",
        tag: peerUin ? `tcq-msg-${peerUin}` : "tcq-desktop-wake"
      });
      n.onclick = () => {
        window.focus();
        if (hasChat(peerUin)) {
          selectPeerChat(peerUin);
        }
        n.close();
      };
      return;
    } catch {
      // Fallback for WebView environments where new Notification() requires SW or Tauri IPC
    }
  }
  if (isTauri && typeof window.__TAURI_INTERNALS__?.invoke === "function") {
    window.__TAURI_INTERNALS__
      .invoke("plugin:notification|notify", { options: { title, body: bodyText } })
      .catch(() => {});
  }
}

function getKnownWorkspaceMessageIds(hubUin, channelName = null) {
  const list = state.chats?.[hubUin];
  if (!Array.isArray(list) || list.length === 0) return [];
  const prefix = `ws:${hubUin}:`;
  const ids = [];
  const seen = new Set();
  for (let i = list.length - 1; i >= 0 && ids.length < 160; i--) {
    const m = list[i];
    if (!m) continue;
    if (channelName && m.wsChannel && m.wsChannel !== channelName) continue;
    let rawId = "";
    if (typeof m.id === "string" && m.id.startsWith(prefix)) {
      rawId = m.id.slice(prefix.length);
    } else if (typeof m.wsHubId === "string" && m.wsHubId) {
      rawId = m.wsHubId;
    }
    if (rawId && !seen.has(rawId)) {
      seen.add(rawId);
      ids.push(rawId);
    }
  }
  return ids;
}

function renderWorkspaceChannelBar() {
  const bar = document.getElementById("chat-workspace-bar");
  if (!bar) return;
  const peer = activePeerUin ? state.contacts?.[activePeerUin] : null;
  const isTrustedWs = Boolean(peer?.trustedWorkspace);
  const wsMeta = isTrustedWs && activePeerUin ? state.workspaces?.[activePeerUin] : null;

  // Fix Audit #2: 若聯絡人屬於工作／AI 分層且宣告為工作區，但使用者本人尚未按「信任啟用」，僅顯示確認提示列，絕不載入任何未授權歷史！
  const pendingOffer =
    !isTrustedWs &&
    activePeerUin &&
    (peer?.tier === "work" || peer?.tier === "bot")
      ? pendingWorkspaceOffers.get(activePeerUin)
      : null;

  if (pendingOffer) {
    bar.classList.remove("hidden");
    bar.innerHTML = "";
    const msgSpan = document.createElement("span");
    msgSpan.className = "field-hint";
    msgSpan.textContent = `🏢 此節點宣告為多頻道工作區「${pendingOffer.workspaceName}」。僅在確認為你信任的自架工作區時才啟用：`;
    const trustBtn = document.createElement("button");
    trustBtn.type = "button";
    trustBtn.className = "btn btn-sm btn-primary";
    trustBtn.textContent = "信任並啟用多頻道模式";
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "btn btn-sm btn-ghost";
    dismissBtn.textContent = "忽略";

    trustBtn.addEventListener("click", async () => {
      if (!activePeerUin || !state.contacts[activePeerUin]) return;
      state.contacts[activePeerUin].trustedWorkspace = true;
      pendingWorkspaceOffers.delete(activePeerUin);
      await persistState();
      renderWorkspaceChannelBar();
      sendSealedPacket(activePeerUin, {
        kind: "workspace-cmd",
        body: {
          action: "sync",
          channel: "general",
          knownIds: getKnownWorkspaceMessageIds(activePeerUin, "general")
        },
        ephemeral: false
      }).catch(() => {});
    });
    dismissBtn.addEventListener("click", () => {
      if (activePeerUin) pendingWorkspaceOffers.delete(activePeerUin);
      renderWorkspaceChannelBar();
    });

    bar.append(msgSpan, trustBtn, dismissBtn);
    return;
  }

  if (!wsMeta || !Array.isArray(wsMeta.channels) || wsMeta.channels.length === 0) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }

  bar.classList.remove("hidden");
  bar.innerHTML = "";

  const badge = document.createElement("span");
  badge.className = "ws-hub-badge";
  badge.textContent = `🏢 ${wsMeta.workspaceName || "工作區"}`;
  bar.appendChild(badge);

  const tabs = document.createElement("div");
  tabs.className = "ws-ch-tabs";
  const currentCh = wsMeta.activeChannel || "general";

  for (const ch of wsMeta.channels) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `ws-ch-tab${ch.name === currentCh ? " on" : ""}`;
    btn.textContent = `#${ch.name}`;
    if (ch.topic) btn.title = ch.topic;
    btn.addEventListener("click", async () => {
      if (!activePeerUin || !state.workspaces?.[activePeerUin]) return;
      state.workspaces[activePeerUin].activeChannel = ch.name;
      renderWorkspaceChannelBar();
      renderChatTimeline();
      persistState();
      sendSealedPacket(activePeerUin, {
        kind: "workspace-cmd",
        body: {
          action: "switch-channel",
          channel: ch.name,
          knownIds: getKnownWorkspaceMessageIds(activePeerUin, ch.name)
        },
        ephemeral: false
      }).catch(() => {});
    });
    tabs.appendChild(btn);
  }
  bar.appendChild(tabs);

  // Non-blocking inline "+ 新頻道" creator + disable workspace button
  const addBox = document.createElement("div");
  addBox.className = "ws-ch-add-inline";
  const openAddBtn = document.createElement("button");
  openAddBtn.type = "button";
  openAddBtn.className = "btn btn-sm btn-ghost";
  openAddBtn.textContent = "+ 新頻道";

  const addInput = document.createElement("input");
  addInput.type = "text";
  addInput.className = "input input-sm hidden";
  addInput.placeholder = "頻道名 (如 qa)";
  addInput.maxLength = 24;
  addInput.autocomplete = "off";

  const confirmAddBtn = document.createElement("button");
  confirmAddBtn.type = "button";
  confirmAddBtn.className = "btn btn-sm btn-primary hidden";
  confirmAddBtn.textContent = "建立";

  const exitWsBtn = document.createElement("button");
  exitWsBtn.type = "button";
  exitWsBtn.className = "btn btn-sm btn-ghost";
  exitWsBtn.title = "關閉此聯絡人的多頻道工作區模式";
  exitWsBtn.textContent = "退出頻道檢視";
  exitWsBtn.addEventListener("click", async () => {
    if (!activePeerUin || !state.contacts[activePeerUin]) return;
    state.contacts[activePeerUin].trustedWorkspace = false;
    delete state.workspaces[activePeerUin];
    state.chats[activePeerUin] = (state.chats[activePeerUin] || []).filter((m) => !m.wsChannel);
    await persistState();
    renderWorkspaceChannelBar();
    renderChatTimeline();
  });

  openAddBtn.addEventListener("click", () => {
    openAddBtn.classList.add("hidden");
    addInput.classList.remove("hidden");
    confirmAddBtn.classList.remove("hidden");
    addInput.focus();
  });

  const submitNewChannel = async () => {
    const raw = addInput.value.trim().replace(/^#+/, "");
    if (!raw || !activePeerUin) {
      addInput.classList.add("hidden");
      confirmAddBtn.classList.add("hidden");
      openAddBtn.classList.remove("hidden");
      return;
    }
    confirmAddBtn.disabled = true;
    try {
      await sendSealedPacket(activePeerUin, {
        kind: "workspace-cmd",
        body: { action: "create-channel", channel: raw },
        ephemeral: false
      });
      addInput.value = "";
    } catch (err) {
      showToast(err.message || "建立頻道失敗", { variant: "error" });
    } finally {
      confirmAddBtn.disabled = false;
      addInput.classList.add("hidden");
      confirmAddBtn.classList.add("hidden");
      openAddBtn.classList.remove("hidden");
    }
  };

  confirmAddBtn.addEventListener("click", submitNewChannel);
  addInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      submitNewChannel();
    } else if (ev.key === "Escape") {
      addInput.classList.add("hidden");
      confirmAddBtn.classList.add("hidden");
      openAddBtn.classList.remove("hidden");
    }
  });

  addBox.appendChild(openAddBtn);
  addBox.appendChild(addInput);
  addBox.appendChild(confirmAddBtn);
  addBox.appendChild(exitWsBtn);
  bar.appendChild(addBox);
}

function renderChatTimeline() {
  if (!activePeerUin) return;
  const group = groupOf(activePeerUin);
  if (group) return void renderGroupTimeline(group);
  const peer = state.contacts[activePeerUin];
  const allMessages = state.chats[activePeerUin] || [];
  const isTrustedWs = Boolean(peer?.trustedWorkspace);
  const wsMeta = isTrustedWs ? state.workspaces?.[activePeerUin] || null : null;
  const activeWsChannel = wsMeta?.activeChannel || "general";
  const messages = wsMeta
    ? allMessages.filter((m) => !m.wsChannel || m.wsChannel === activeWsChannel)
    : allMessages.filter((m) => !m.wsChannel);
  const timeline = dom.chatTimeline;
  timeline.innerHTML = "";

  const secNote = document.createElement("div");
  secNote.className = "chat-security-note";
  if (wsMeta) {
    const chInfo = (wsMeta.channels || []).find((c) => c.name === activeWsChannel);
    secNote.textContent = `🏢 ${wsMeta.workspaceName} · #${activeWsChannel}${chInfo?.topic ? `（${chInfo.topic}）` : ""} — 頻道訊息由工作區節點 #${peer.uin} 保存於其主機並加密轉發（注意：轉發訊息由該工作區節點簽章，非各成員直接點對點簽章）。`;
  } else if (String(peer.uin) === "100") {
    // Fix Audit #1 & Re-audit #3: 對官方 #100 客服誠實揭露同機託管與 Gemini 模型防濫用短期暫存政策
    secNote.textContent = `與 ${getDisplayNick(peer)}（#100）的連線於瀏覽器端加密傳送；誠實隱私提示：#100 為官方直接託管於同台雲端伺服器的官方客服節點（私鑰存於官方資料庫）並串接 Google Gemini 模型（已設定 store:false 關閉對話存檔且不拿來訓練模型；Google 仍會依防濫用政策短期暫存請求），因此傳給 #100 的提問官方客服引擎與模型商可讀取。`;
    const human = document.createElement("p");
    human.className = "chat-human-contact";
    human.innerHTML = `想找真人？寫信到 <a href="mailto:hello@satsumacreative.tw">hello@satsumacreative.tw</a>`;
    secNote.prepend(human);
  } else if (isHousePersona(peer)) {
    secNote.textContent = `${peer.publicProfile.bio || ""}（AI 角色，由 TCQ 與 Google Gemini 提供，兩者讀得到這裡的對話）`;
  } else {
    secNote.textContent = state.identity?.isGuest
      ? `與 ${getDisplayNick(peer)}（${getUinLabel(peer.uin)}）的對話內容經 X25519 + AES-256-GCM 端對端加密與 Ed25519 收件綁定驗章。臨時訪客訊息僅於對方在線時即時轉發，不在線時不會保留；若需離線信箱留言，請點選上方按鈕免費領取正式門牌。`
      : `與 ${getDisplayNick(peer)}（${getUinLabel(peer.uin)}）的對話內容經 X25519 + AES-256-GCM 端對端加密與 Ed25519 收件綁定驗章；私鑰僅存雙方裝置，伺服器無法解密內容，亦不儲存對話紀錄與聯絡人清單。`;
  }
  if (EMBED_UIN) renderEmbedGreeting(timeline, messages.length === 0);
  else timeline.appendChild(secNote);
  if (!EMBED_UIN && isHousePersona(peer) && peer.publicProfile.hello) timeline.appendChild(buildPersonaHello(peer.publicProfile.hello));
  if (!EMBED_UIN && messages.length === 0 && isHousePersona(peer)) timeline.appendChild(buildPersonaStarters(peer));

  for (const msg of messages) {
    timeline.appendChild(buildMessageElement(msg, activePeerUin));
  }

  timeline.scrollTop = timeline.scrollHeight;
}

/** 官方角色的文字裡，只有我們自己的網站變成可以點的連結；其他網址（可能是 AI 編的）維持純文字 */
const OWN_LINK_HOSTS = new Set([
  "tcq.tw", "tarot-ai.saomin.tw", "minus.tw", "shop.minus.tw", "94eat.com", "satsumacreative.tw",
  "misu.tw", "grabquiz.com", "dshow.com.tw", "thepokerscope.com",
  "www.youtube.com", "youtu.be", "line.me"
]);

function linkOwnSites(el) {
  const ownLinePaths = ["/R/ti/p/%4094eat", "/R/ti/p/@141bhpwa"]; // 我們自己的兩個 LINE 官方帳號
  const text = el.textContent;
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(/https:\/\/[\w\-./~%@#?=&+]+/g)) {
    const raw = m[0].replace(/[.?&]+$/, "");
    let url;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (!OWN_LINK_HOSTS.has(url.hostname) || url.username || url.port) continue;
    if (url.hostname === "www.youtube.com" && url.pathname !== "/@ushidoki") continue;
    // 誰都能開帳號的平台只放行我們自己的那幾個網址；加裝置連結不能從角色的話裡點出去
    if (url.hostname === "line.me" && !ownLinePaths.includes(url.pathname)) continue;
    if (url.hostname === "youtu.be" && (!/^\/[\w-]{11}$/.test(url.pathname) || url.search || url.hash)) continue;
    if (url.hostname === "tcq.tw" && /^\/link\/?$/.test(url.pathname)) continue;
    const a = document.createElement("a");
    a.href = url.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.className = "own-link";
    a.textContent = raw.replace(/^https:\/\//, "").replace(/\/$/, "");
    parts.push(text.slice(last, m.index), a);
    last = m.index + raw.length;
  }
  if (parts.length) el.replaceChildren(...parts, text.slice(last));
}

/** 角色先開口的第一句，不算進對話紀錄 */
function buildPersonaHello(text) {
  const row = document.createElement("article");
  row.className = "msg-row in persona-hello";
  const bubble = document.createElement("div");
  bubble.className = "msg-bubble";
  const body = document.createElement("div");
  body.textContent = text;
  bubble.appendChild(body);
  row.appendChild(bubble);
  return row;
}

function buildPersonaStarters(peer) {
  const wrap = document.createElement("div");
  wrap.className = "action-chips persona-starters";
  for (const line of Array.isArray(peer.publicProfile?.starters) ? peer.publicProfile.starters : []) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "action-chip";
    chip.textContent = line;
    chip.addEventListener("click", () => {
      // 句尾是冒號的要使用者接著貼內容，只填進輸入框
      if (!/[：:]$/.test(line)) return void sendChatMessage(line, "note");
      dom.composerInput.value = line;
      dom.composerInput.focus();
    });
    wrap.appendChild(chip);
  }
  return wrap;
}

function buildMessageElement(msg, peerUin = activePeerUin) {
  if (msg.kind === "sys") return buildGroupNoticeElement(msg);
  const row = document.createElement("article");
  row.className = `msg-row ${msg.dir === "out" ? "out" : "in"}`;
  row.dataset.msgId = msg.id;

  const bubble = document.createElement("div");
  bubble.className = "msg-bubble";

  const burnClosed = msg.burn && (msg.burn.gone || (msg.dir === "in" && !msg.burn.until));
  if (burnClosed) bubble.appendChild(createBurnCover(msg, peerUin));

  if (msg.gFrom) {
    const who = document.createElement("div");
    who.className = "msg-ws-sender";
    who.textContent = groupMemberLabel(state.groups[peerUin], msg.gFrom);
    bubble.appendChild(who);
  }

  if (msg.wsSenderNick || msg.wsChannel) {
    const senderHead = document.createElement("div");
    senderHead.className = "msg-ws-sender";
    const relayedPrefix = msg.dir === "in" && peerUin ? `[工作區 #${peerUin} 轉發] ` : "";
    const who = msg.wsSenderUin && msg.wsSenderUin !== "system"
      ? `${msg.wsSenderNick || "成員"} (#${msg.wsSenderUin})`
      : (msg.wsSenderNick || "系統公告");
    const spanWho = document.createElement("span");
    spanWho.textContent = msg.wsChannel ? `${relayedPrefix}${who} · #${msg.wsChannel}` : `${relayedPrefix}${who}`;
    senderHead.appendChild(spanWho);
    if (msg.pinned) {
      const pinBadge = document.createElement("span");
      pinBadge.className = "msg-ws-pin-tag";
      pinBadge.textContent = "置頂";
      senderHead.appendChild(pinBadge);
    }
    bubble.appendChild(senderHead);
  }

  if (burnClosed) {
    // 還沒打開或已經刪除，內容不放進畫面
  } else if (msg.kind === "knock") {
    bubble.classList.add("kind-knock");
    const label = document.createElement("div");
    label.className = "knock-label";
    label.innerHTML = `
      <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
      <span>有聲敲門</span>
    `;
    bubble.appendChild(label);
    const body = document.createElement("div");
    body.textContent = msg.text || "敲了敲門";
    bubble.appendChild(body);
  } else if (msg.kind === "invite-gift") {
    bubble.classList.add("kind-invite");
    const head = document.createElement("div");
    head.className = "invite-card-head";
    head.innerHTML = `
      <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M16 12h.01"/><path d="M3 10h18"/></svg>
      <span>正式公民門牌邀請碼</span>
    `;
    bubble.appendChild(head);

    const note = document.createElement("div");
    note.textContent = msg.note || "送你一張正式公民門牌邀請碼。";
    bubble.appendChild(note);

    const codeBox = document.createElement("div");
    codeBox.className = "invite-code-box";
    codeBox.textContent = msg.inviteCode || "";
    bubble.appendChild(codeBox);

    const actions = document.createElement("div");
    actions.className = "invite-card-actions";

    if (state.identity?.isGuest && msg.dir === "in" && msg.inviteCode) {
      const upgradeBtn = document.createElement("button");
      upgradeBtn.type = "button";
      upgradeBtn.className = "btn btn-sm btn-primary";
      upgradeBtn.textContent = "自選或隨機領號升級";
      upgradeBtn.addEventListener("click", () => {
        openGuestUpgradeDrawer(msg.inviteCode);
      });
      actions.appendChild(upgradeBtn);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-sm";
    copyBtn.textContent = "複製邀請碼";
    copyBtn.addEventListener("click", () => copyToClipboard(msg.inviteCode || "", "邀請碼已複製"));
    actions.appendChild(copyBtn);

    if (!state.identity?.isGuest && msg.dir === "in" && msg.inviteCode) {
      const alreadySaved = (state.invites || []).some((i) => i.code === msg.inviteCode);
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "btn btn-sm";
      saveBtn.textContent = alreadySaved ? "已收入錢包" : "收入邀請碼錢包";
      saveBtn.disabled = alreadySaved;
      saveBtn.addEventListener("click", async () => {
        if (!(state.invites || []).some((i) => i.code === msg.inviteCode)) {
          state.invites.unshift({ code: msg.inviteCode, used: false, giftedTo: null, createdAt: Date.now() });
          await persistState();
          renderInviteCount();
        }
        saveBtn.textContent = "已收入錢包";
        saveBtn.disabled = true;
        showToast("邀請碼已收入本機錢包", { variant: "success" });
      });
      actions.appendChild(saveBtn);
    }

    bubble.appendChild(actions);
  } else if (msg.kind === "file" && msg.file) {
    const { name, mime, size, dataB64, dataOmittedFromCloud } = msg.file;
    const blobUrl = dataB64 ? getOrCreateFileObjectUrl(msg.id, mime, dataB64) : "";
    const isVoice = Boolean(msg.file.voiceMs && blobUrl);
    if (isVoice) bubble.appendChild(createVoicePlayer(msg, blobUrl));

    if (blobUrl && String(mime || "").startsWith("image/")) {
      const img = document.createElement("img");
      img.className = "msg-file-img";
      img.src = blobUrl;
      img.alt = name || "傳送的圖片";
      bubble.appendChild(img);
    }

    const fileCard = document.createElement("div");
    fileCard.className = "msg-file-card";
    fileCard.classList.toggle("hidden", isVoice || Boolean(msg.burn));
    fileCard.innerHTML = `
      <div class="msg-file-meta">
        <span class="msg-file-name">${escapeHtml(name || "附件檔案")}</span>
        <span class="msg-file-size">${escapeHtml(formatBytes(size || 0))}${dataOmittedFromCloud && !blobUrl ? " · 大型直傳檔僅留存原裝置" : ""}</span>
      </div>
    `;
    if (blobUrl) {
      const dlLink = document.createElement("a");
      dlLink.href = blobUrl;
      dlLink.download = name || "tcq-attachment";
      dlLink.className = "btn btn-sm";
      dlLink.textContent = "下載";
      fileCard.appendChild(dlLink);
    }
    bubble.appendChild(fileCard);
  } else {
    // Standard "note" or AI streaming message
    const textSpan = document.createElement("span");
    textSpan.textContent = msg.text || "";
    if (msg.dir === "in" && !msg.streaming && isHousePersona(state.contacts[peerUin])) linkOwnSites(textSpan);
    bubble.appendChild(textSpan);

    if (msg.streaming) {
      const cursor = document.createElement("span");
      cursor.className = "stream-cursor";
      cursor.setAttribute("aria-hidden", "true");
      bubble.appendChild(cursor);
    }
  }

  if (msg.burn && !burnClosed) {
    const note = document.createElement("div");
    note.className = "burn-note";
    if (msg.dir === "in") note.dataset.burnUntil = String(msg.burn.until);
    note.textContent = msg.dir === "in" ? burnCountdownText(msg.burn.until) : "閱後即焚 · 對方看過就刪";
    bubble.appendChild(note);
  }

  row.appendChild(bubble);

  // Quick action chips — strictly ONLY for verified AI Bot incoming replies (Fix #18)
  const isVerifiedBot = Boolean(peerUin && state.contacts[peerUin]?.isBot === true);
  if (isVerifiedBot && msg.dir === "in" && Array.isArray(msg.actions) && msg.actions.length > 0 && !msg.streaming) {
    const chipsWrap = document.createElement("div");
    chipsWrap.className = "action-chips";
    for (const act of msg.actions) {
      if (!act?.label || !act?.prompt) continue;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "action-chip";
      chip.textContent = act.label;
      chip.addEventListener("click", () => {
        if (EMBED_UIN && act.prompt === "/form") {
          postToEmbedHost("form", { messages: recentEmbedQuestions() });
          return;
        }
        sendChatMessage(act.prompt, "note");
      });
      chipsWrap.appendChild(chip);
    }
    row.appendChild(chipsWrap);
  }

  // Footer meta: timestamp + local delivery status ONLY (NO read receipts!)
  const meta = document.createElement("div");
  meta.className = "msg-meta";
  const timeEl = document.createElement("span");
  timeEl.className = "msg-time";
  timeEl.textContent = msg.noTime ? "" : formatTime(msg.ts);
  meta.appendChild(timeEl);

  if (msg.via === "p2p") {
    const p2pTag = document.createElement("span");
    p2pTag.textContent = "P2P";
    meta.appendChild(p2pTag);
  }

  if (msg.dir === "out" && msg.to) {
    meta.appendChild(buildGroupDeliveryElement(peerUin, msg));
  } else if (msg.dir === "out" && !msg.burn?.gone && !(EMBED_UIN && !isDeliveryWarning(msg.delivery))) {
    const statusEl = document.createElement("span");
    statusEl.textContent = EMBED_UIN ? embedUi().unsent : deliveryLabel(msg.delivery);
    if (isDeliveryWarning(msg.delivery)) {
      statusEl.className = "delivery-warn";
    }
    meta.appendChild(statusEl);
  }

  row.appendChild(meta);
  return row;
}

function isDeliveryWarning(delivery) {
  return (
    delivery === "dropped" ||
    delivery === "mailbox_full" ||
    delivery === "quota_exceeded" ||
    delivery === "too_large" ||
    delivery === "rate_limited"
  );
}

function deliveryLabel(delivery) {
  switch (delivery) {
    case "p2p":
      return "P2P 直連已送出";
    case "sending":
      return "加密傳送中";
    case "live":
      return "已加密送出";
    case "accepted":
      return "已交給中繼站（訪客訊息於對方不在線時不會保留）";
    case "queued":
      return "離線密封暫存";
    case "mailbox_full":
      return "對方離線信箱已滿，未送達";
    case "quota_exceeded":
      return "已達離線暫存配額上限，未送達";
    case "too_large":
      return "封包超過中繼大小上限，未送達";
    case "rate_limited":
      return "傳送頻率過高，未送達";
    case "dropped":
      return "對方離線未送達";
    default:
      return "已加密送出";
  }
}

function appendOrUpdateMessage(peerUin, msg) {
  if (!state.chats[peerUin]) {
    state.chats[peerUin] = [];
  }
  const list = state.chats[peerUin];
  const idx = list.findIndex((m) => m.id === msg.id);
  if (idx >= 0) {
    const existing = list[idx];
    if (msg._allowLocalAckUpdate) {
      if (existing.dir !== "out") return false;
      list[idx] = { ...existing, delivery: msg.delivery };
    } else if (existing.dir === "in" && existing.streaming === true && !existing.locked && msg.dir === "in") {
      // Allow streaming updates ONLY until stream-done locks the message (Fix #14)
      const nextEntry = { ...existing, ...msg };
      delete nextEntry._allowLocalAckUpdate;
      if (nextEntry.streaming === false) {
        nextEntry.locked = true;
      }
      list[idx] = nextEntry;
    } else {
      // Strictly reject peer attempts to overwrite local outgoing or finalized messages
      return false;
    }
  } else {
    const nextEntry = { ...msg };
    delete nextEntry._allowLocalAckUpdate;
    if (nextEntry.dir === "in" && nextEntry.streaming !== true) {
      nextEntry.locked = true;
    }
    list.push(nextEntry);
    const contact = state.contacts[peerUin];
    if (nextEntry.dir === "out" && contact && !contact.isGuest && !contact.addedByMe) {
      contact.addedByMe = true; // 我主動傳過訊息就算認識；他先前發來的群組邀請這時才出現
      if (Object.values(state.groups).some((g) => g.owner === peerUin && g.me.st === "invited")) renderRoster();
    }
    // Keep local history reasonable per peer
    if (list.length > 300) {
      list.splice(0, list.length - 300);
    }
  }

  if (activePeerUin === peerUin && currentNav === "chat") {
    const existingEl = dom.chatTimeline.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`);
    const nextEl = buildMessageElement(idx >= 0 ? list[idx] : list[list.length - 1], peerUin);
    if (existingEl) {
      existingEl.replaceWith(nextEl);
    } else {
      dom.chatTimeline.querySelector(".persona-starters")?.remove();
      dom.chatTimeline.appendChild(nextEl);
    }
    dom.chatTimeline.scrollTop = dom.chatTimeline.scrollHeight;
  }
  return true;
}

function renderPeerLiveTyping() {
  if (!activePeerUin) {
    dom.liveTypingBar.classList.add("hidden");
    return;
  }
  const entry = peerTypingMap.get(activePeerUin);
  if (!entry || !entry.active || !entry.preview) {
    dom.liveTypingBar.classList.add("hidden");
    return;
  }
  const peer = state.contacts[activePeerUin];
  dom.liveTypingLabel.textContent = EMBED_UIN ? `${getDisplayNick(peer)} ${embedUi().typing}` : `${getDisplayNick(peer)} 正在即時輸入`;
  dom.liveTypingText.textContent = entry.preview;
  dom.liveTypingBar.classList.remove("hidden");
}

/* ==========================================================================
   Sending Sealed Packets (WebRTC P2P First, Sealed WebSocket Fallback)
   ========================================================================== */

async function sendSealedPacket(peerUin, { kind, body, id = null, ephemeral = false, forceRelay = false }) {
  const peer = state.contacts[peerUin];
  if (!peer?.encPub) {
    throw new Error("缺少對方加密公鑰，無法建立密封封包。");
  }

  const packetId = id || randomId(10);
  const ts = Date.now();
  const seal = await sealEnvelope({
    senderIdentity: {
      id: state.identity.id,
      signPub: state.identity.signPub,
      encPub: state.identity.encPub,
      signPrivKey: state.identity.signPrivKey,
      signPrivJwk: state.identity.signPrivJwk,
      nick: sanitizeNick(state.profile.nick) || getUinLabel(state.identity.id)
    },
    recipientId: peerUin,
    recipientEncPubX: peer.encPub,
    packet: { id: packetId, ts, kind, body }
  });

  // Prefer WebRTC P2P DataChannel ONLY for trusted peers when open and not signaling itself
  const p2p = p2pPeers.get(peerUin);
  if (!forceRelay && isTrustedForP2P(peerUin) && p2p?.dc?.readyState === "open") {
    try {
      await sendP2PSealedOverDataChannel(p2p.dc, seal);
      return { id: packetId, ts, via: "p2p" };
    } catch {
      // Fallback transparently to sealed relay if payload still fits relay ceiling
    }
  }

  if (!ws || ws.readyState !== WebSocket.OPEN || !wsAuthed) {
    throw new Error("尚未連線至中繼伺服器，請稍候再試。");
  }

  const relayFrame = {
    type: "relay",
    reqId: packetId,
    to: peerUin,
    ephemeral: Boolean(ephemeral),
    seal
  };
  const vp = peerVipPasses.get(peerUin);
  if (vp && Number(vp.exp) > Date.now() && typeof vp.sig === "string") {
    relayFrame.vipPass = vp;
  }
  ws.send(JSON.stringify(relayFrame));

  return { id: packetId, ts, via: "relay" };
}

/** 官方 AI 角色（伺服器標記 house；一般人的公開簡介帶不了這個欄位） */
const isHousePersona = (peer) => Boolean(peer?.isBot && peer.publicProfile?.house);

/** 伺服器不留對話，所以每次把最近的內容附給 AI 角色，它才接得下去 */
function recentTurnsForPersona(uin) {
  return (state.chats[uin] || [])
    .filter((m) => m.text && !m.streaming && !m.burn)
    .slice(-40)
    .map((m) => ({ role: m.dir === "out" ? "user" : "assistant", text: String(m.text).slice(0, 700) }));
}

async function sendChatMessage(rawText, kind = "note") {
  if (!activePeerUin) return false;
  if (isGroupId(activePeerUin)) return sendGroupText(activePeerUin, rawText);
  const targetPeer = activePeerUin;
  const text = String(rawText ?? "").trim();
  if (!text && kind === "note") return false;

  const burn = kind === "note" && burnNext;
  const finalText = text || "敲了敲門，在嗎？";
  // Fix Audit #2: 當使用者本人主動向該節點送出 /join-workspace 通行碼時，才將該聯絡人標記為使用者認可的工作區節點
  if (
    state.contacts[targetPeer] &&
    (/^\/(?:join-workspace|auth|redeem)\s+[A-Z0-9-]{8,24}$/i.test(finalText) ||
      /^(?:OWNER|JOIN)-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(finalText))
  ) {
    state.contacts[targetPeer].trustedWorkspace = true;
    pendingWorkspaceOffers.delete(targetPeer);
  }
  const isTrustedWs = Boolean(state.contacts[targetPeer]?.trustedWorkspace);
  const wsMeta = isTrustedWs ? state.workspaces?.[targetPeer] || null : null;
  const isSlashCmd = finalText.startsWith("/");
  const wsChannel = wsMeta && !isSlashCmd ? (wsMeta.activeChannel || "general") : null;
  const wireText = wsChannel && !/^\[#[^\]]+\]/.test(finalText)
    ? `[#${wsChannel}] ${finalText}`
    : finalText;
  showFeedback(dom.composerFeedback, "");

  if (waitingForRelay) return false;
  try {
    await waitForRelay(targetPeer);
    const packetId = randomId(10);
    const body = burn
      ? { text: BURN_FALLBACK_TEXT, burn: { text: finalText } }
      : kind === "knock"
      ? { text: wireText }
      : { text: wireText, replyTo: null, actions: [], ...(EMBED_UIN ? embedMeta() : {}) };
    if (isHousePersona(state.contacts[targetPeer])) body.ctx = recentTurnsForPersona(targetPeer);

    const { ts, via } = await sendSealedPacket(targetPeer, {
      kind,
      body,
      id: packetId,
      ephemeral: false
    });

    if (via === "relay") {
      pendingRelayReqs.set(packetId, { peerUin: targetPeer, msgId: packetId });
    }

    appendOrUpdateMessage(targetPeer, {
      id: packetId,
      dir: "out",
      kind,
      text: finalText,
      ...(burn ? { burn: {} } : {}),
      ...(wsChannel
        ? {
            wsChannel,
            wsSenderUin: state.identity.id,
            wsSenderNick: sanitizeNick(state.profile.nick) || `#${state.identity.id}`
          }
        : {}),
      ts,
      via,
      delivery: via === "p2p" ? "p2p" : "sending"
    });
    if (via === "p2p") shareMessageWithOwnDevices(targetPeer, packetId);
    if (burn && activePeerUin === targetPeer) setBurnMode(false);
    await persistState();
    composerDrafts.delete(targetPeer);

    // Clear live typing preview on send
    if (liveTypingEnabled.get(targetPeer)) {
      sendLiveTypingSignal(targetPeer, "", false);
    }

    if (kind === "knock") {
      playKnockChime();
      triggerKnockHeaderPulse();
    } else {
      playNoteTick();
    }
    if (EMBED_UIN) armEmbedReplyTimer(finalText);
    return true;
  } catch (err) {
    showFeedback(dom.composerFeedback, EMBED_UIN ? embedUi().failed : err.message || "訊息送出失敗。", "error");
    return false;
  }
}

/** 剛打開頁面就按送出時，連線還沒好：等一下再送，不要直接報錯 */
let waitingForRelay = false;
async function waitForRelay(peerUin) {
  const ready = () => (ws?.readyState === WebSocket.OPEN && wsAuthed) || p2pPeers.get(peerUin)?.dc?.readyState === "open";
  if (ready() || navigator.onLine === false) return;
  waitingForRelay = true;
  try {
    for (let i = 0; i < 50 && !ready(); i++) await new Promise((done) => setTimeout(done, 100));
  } finally {
    waitingForRelay = false;
  }
}

/* ---------- 閱後即焚 ---------- */

let burnNext = false; // 只管下一則，送出就關掉

function canBurnTo(uin) {
  const peer = state.contacts[uin];
  return Boolean(peer && !EMBED_UIN && !peer.isBot && !peer.trustedWorkspace);
}

function setBurnMode(on) {
  if (on === burnNext) return;
  burnNext = on;
  dom.btnBurn.classList.toggle("on", on);
  dom.btnBurn.setAttribute("aria-pressed", String(on));
  dom.composerRow.classList.toggle("burn-on", on);
  dom.composerNote.parentElement.classList.toggle("burn-on", on);
  dom.composerInput.placeholder = on ? "這則看完就刪..." : "輸入無聲紙條...";
  dom.composerNote.textContent = on ? "對方打開後 10 秒，兩邊都刪除。擋不住截圖。" : "無已讀回條設計 · 僅顯示本機加密送出狀態";
  // 即時逐字會把還沒送出的字給對方看，這則不能用
  if (on && activePeerUin && liveTypingEnabled.get(activePeerUin)) sendLiveTypingSignal(activePeerUin, "", false);
}

function burnCountdownText(until) {
  return `${Math.max(0, Math.ceil((until - Date.now()) / 1000))} 秒後刪除`;
}

function createBurnCover(msg, peerUin) {
  if (msg.burn.gone) {
    const ash = document.createElement("span");
    ash.className = "burn-ash";
    ash.textContent = msg.dir === "in" ? "閱後即焚 · 已刪除" : msg.burn.seen ? "閱後即焚 · 對方看過，已刪除" : "閱後即焚 · 滿 24 小時，已刪除";
    return ash;
  }
  const missing = msg.file && !msg.file.dataB64;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "burn-cover";
  btn.disabled = Boolean(missing);
  const what = msg.file ? (msg.file.voiceMs ? "語音" : "照片") : "訊息";
  btn.innerHTML = `<strong>閱後即焚${what}</strong><span>${missing ? "檔案太大，請在收到的那台裝置打開" : `點開 ${burnSeconds(msg)} 秒後刪除，對方會知道你看過`}</span>`;
  btn.addEventListener("click", () => openBurn(peerUin, msg.id));
  return btn;
}

function repaintMessage(peerUin, msg) {
  if (activePeerUin !== peerUin) return null;
  const el = dom.chatTimeline.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`);
  const next = buildMessageElement(msg, peerUin);
  el?.replaceWith(next);
  return el ? next : null;
}

function openBurn(peerUin, id) {
  const msg = (state.chats[peerUin] || []).find((m) => m.id === id);
  if (!isLiveBurn(msg) || msg.dir !== "in" || msg.burn.until) return;
  msg.burn = { until: Date.now() + burnSeconds(msg) * 1000, tell: true };
  const el = repaintMessage(peerUin, msg);
  if (msg.file?.voiceMs) el?.querySelector(".voice-msg")?.click();
  if (el === dom.chatTimeline.lastElementChild) dom.chatTimeline.scrollTop = dom.chatTimeline.scrollHeight;
  sendToOwnDevices({ op: "burn", peer: peerUin, id });
  persistState();
  tickBurns();
}

function burnMessage(peerUin, msg, seen) {
  burnToAsh(msg, seen);
  if (voicePlaying?.id === msg.id) stopVoice();
  const url = fileBlobUrlCache.get(msg.id);
  if (url) URL.revokeObjectURL(url);
  fileBlobUrlCache.delete(msg.id);
  repaintMessage(peerUin, msg);
}

/** 每秒一次：更新倒數、刪掉到期的、補送還沒告訴對方的「看過了」 */
function tickBurns() {
  if (!state.identity) return;
  const now = Date.now();
  let changed = false;
  for (const [peerUin, list] of Object.entries(state.chats)) {
    for (const msg of list) {
      if (!msg.burn) continue;
      if (isBurnDue(msg, now)) {
        burnMessage(peerUin, msg, msg.dir === "in");
        changed = true;
      }
      if (msg.burn.tell && wsAuthed && ws?.readyState === WebSocket.OPEN && state.contacts[peerUin]) {
        const { burn } = msg;
        delete burn.tell;
        changed = true;
        // 走中繼，寄件人的每台裝置才都收得到
        sendSealedPacket(peerUin, { kind: "burn", body: { id: msg.id }, forceRelay: true }).catch(() => {
          msg.burn.tell = true;
        });
      }
    }
  }
  for (const el of dom.chatTimeline.querySelectorAll("[data-burn-until]")) {
    el.textContent = burnCountdownText(Number(el.dataset.burnUntil));
  }
  if (changed) persistState();
}

function cleanIncomingFile(raw) {
  // Enforce strict incoming file size cap to prevent IndexedDB bloat DoS (Fix #17)
  const maxB64Len = Math.ceil(P2P_FILE_LIMIT * 1.4);
  if (!raw?.dataB64 || typeof raw.dataB64 !== "string" || raw.dataB64.length > maxB64Len) return null;
  return {
    name: String(raw.name || "attachment").slice(0, 120),
    mime: String(raw.mime || "application/octet-stream").slice(0, 80),
    size: Number(raw.size || 0),
    dataB64: raw.dataB64,
    ...(cleanVoiceMs(raw.voiceMs) ? { voiceMs: cleanVoiceMs(raw.voiceMs) } : {})
  };
}

/** 收到的閱後即焚內容；一般訊息回 null */
function readIncomingBurn(body) {
  if (!body.burn || typeof body.burn !== "object") return null;
  const file = body.burn.file ? cleanIncomingFile(body.burn.file) : null;
  if (file && (file.voiceMs || isBurnImage(file.mime))) return { kind: "file", text: "", file, burn: {} };
  return typeof body.burn.text === "string" ? { text: body.burn.text, burn: {} } : null;
}

/* ---------- 語音訊息 ---------- */

let voicePlaying = null; // { id, audio, ms }

function cleanVoiceMs(raw) {
  const ms = Math.round(Number(raw));
  return ms > 0 ? Math.min(ms, VOICE_MAX_MS) : 0;
}

function paintVoicePlayers() {
  for (const el of dom.chatTimeline.querySelectorAll(".voice-msg")) {
    const on = voicePlaying?.id === el.dataset.voiceId;
    const at = on ? voicePlaying.audio.currentTime * 1000 : 0;
    const total = Number(el.dataset.ms);
    el.classList.toggle("playing", on);
    el.querySelector(".voice-track i").style.width = `${Math.min(100, (at / total) * 100)}%`;
    el.querySelector(".voice-time").textContent = formatVoiceTime(on ? at : total);
    el.setAttribute("aria-label", `${on ? "停止" : "播放"}語音訊息，${Math.round(total / 1000)} 秒`);
  }
}

function stopVoice() {
  const v = voicePlaying;
  voicePlaying = null;
  v?.audio.pause();
  paintVoicePlayers();
}

function createVoicePlayer(msg, blobUrl) {
  const ms = cleanVoiceMs(msg.file.voiceMs);
  const el = document.createElement("button");
  el.type = "button";
  el.className = "voice-msg";
  el.dataset.voiceId = msg.id;
  el.dataset.ms = String(ms);
  el.style.width = `${Math.round(140 + (ms / VOICE_MAX_MS) * 120)}px`; // 越長的語音越寬
  el.innerHTML = `
    <svg class="ico" data-icon="play" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg>
    <svg class="ico" data-icon="stop" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7" y="6" width="3.6" height="12" rx="1"/><rect x="13.4" y="6" width="3.6" height="12" rx="1"/></svg>
    <span class="voice-track"><i></i></span>
    <span class="voice-time">${formatVoiceTime(ms)}</span>
    ${msg.dir === "in" && !msg.heard ? `<span class="voice-new" title="還沒聽"></span>` : ""}
  `;
  el.addEventListener("click", async () => {
    if (voicePlaying?.id === msg.id) {
      stopVoice();
      return;
    }
    stopVoice();
    const audio = new Audio(blobUrl);
    const mine = { id: msg.id, audio };
    voicePlaying = mine;
    audio.addEventListener("timeupdate", paintVoicePlayers);
    audio.addEventListener("ended", () => voicePlaying === mine && stopVoice());
    try {
      await audio.play();
    } catch {
      if (voicePlaying !== mine) return;
      stopVoice();
      showToast("這個瀏覽器播不了這則語音，請更新系統或換個瀏覽器再試。");
      return;
    }
    paintVoicePlayers();
    if (msg.dir === "in" && !msg.heard) {
      msg.heard = true;
      el.querySelector(".voice-new")?.remove();
      persistState();
    }
  });
  if (voicePlaying?.id === msg.id) queueMicrotask(paintVoicePlayers);
  return el;
}

function setVoiceMode(on) {
  dom.btnVoiceMode.setAttribute("aria-pressed", String(on));
  dom.btnVoiceMode.title = on ? "改用打字" : "語音訊息";
  dom.btnVoiceMode.setAttribute("aria-label", dom.btnVoiceMode.title);
  dom.btnHoldToTalk.classList.toggle("hidden", !on);
  dom.composerRow.classList.toggle("voice-on", on);
}

function bindVoiceControls() {
  let recordingFor = null;
  const recorder = attachHoldToTalk(dom.btnHoldToTalk, {
    maxBytes: RELAY_FILE_LIMIT,
    onStart: () => {
      stopVoice();
      showFeedback(dom.composerFeedback, "");
      recordingFor = activePeerUin;
      return Boolean(recordingFor);
    },
    onTip: (text) => showFeedback(dom.composerFeedback, text, "error"),
    onSend: ({ file, ms }) => {
      if (activePeerUin === recordingFor) sendFileMessage(file, { voiceMs: ms });
    }
  });
  dom.btnVoiceMode.addEventListener("click", async () => {
    const on = dom.btnVoiceMode.getAttribute("aria-pressed") !== "true";
    recorder.cancel();
    showFeedback(dom.composerFeedback, "");
    if (on) {
      try {
        await requestMicrophone();
      } catch (err) {
        showFeedback(dom.composerFeedback, err.message, "error");
        return;
      }
    }
    setVoiceMode(on);
    if (!on) dom.composerInput.focus();
  });
}

function getOrCreateFileObjectUrl(msgId, mime, dataB64) {
  if (!dataB64) return "";
  if (msgId && fileBlobUrlCache.has(msgId)) {
    return fileBlobUrlCache.get(msgId);
  }
  try {
    const binStr = atob(dataB64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mime || "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    if (msgId) {
      if (fileBlobUrlCache.size >= 160) {
        const oldestKey = fileBlobUrlCache.keys().next().value;
        const oldestUrl = fileBlobUrlCache.get(oldestKey);
        fileBlobUrlCache.delete(oldestKey);
        if (oldestUrl) URL.revokeObjectURL(oldestUrl);
      }
      fileBlobUrlCache.set(msgId, url);
    }
    return url;
  } catch {
    return `data:${mime || "application/octet-stream"};base64,${dataB64}`;
  }
}

function isCompressiblePhotoFile(file) {
  if (!file) return false;
  const mime = String(file.type || "").toLowerCase();
  if (mime === "image/gif" || mime === "image/svg+xml") return false;
  if (mime.startsWith("image/")) return true;
  return /\.(jpe?g|png|webp|heic|heif)$/i.test(String(file.name || ""));
}

async function compressPhotoForMaxBytes(file, maxBytes) {
  const objUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("瀏覽器無法解碼此圖片格式"));
      el.src = objUrl;
    });

    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;
    if (!origW || !origH) throw new Error("無法讀取圖片尺寸");

    const steps = maxBytes > 2 * 1024 * 1024
      ? [[2560, 0.86], [2048, 0.8], [1600, 0.75]]
      : [[1680, 0.82], [1440, 0.72], [1280, 0.62], [1024, 0.52], [860, 0.45]];

    const targetCeiling = Math.floor(maxBytes * 0.96);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("無法初始化本機縮圖畫布");

    let bestBlob = null;
    for (const [maxEdge, quality] of steps) {
      const scale = Math.min(1, maxEdge / Math.max(origW, origH));
      const w = Math.max(1, Math.round(origW * scale));
      const h = Math.max(1, Math.round(origH * scale));
      canvas.width = w;
      canvas.height = h;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (!blob) continue;
      bestBlob = blob;
      if (blob.size <= targetCeiling) {
        break;
      }
    }

    if (!bestBlob || bestBlob.size > maxBytes) {
      throw new Error("照片壓縮後仍超過目前通道上限");
    }

    const baseName = String(file.name || "photo").replace(/\.[^.]+$/, "") || "photo";
    return {
      blob: bestBlob,
      name: `${baseName}.jpg`,
      mime: "image/jpeg",
      size: bestBlob.size,
      wasCompressed: true
    };
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

function sanitizeIncomingWorkspaceFile(rawFile) {
  if (!rawFile || typeof rawFile !== "object") return null;
  const dataB64 = typeof rawFile.dataB64 === "string" ? rawFile.dataB64.trim() : "";
  const maxWsB64Len = Math.ceil(RELAY_FILE_LIMIT * 1.4);
  if (!dataB64 || dataB64.length > maxWsB64Len) return null;
  return {
    name: String(rawFile.name || "attachment").slice(0, 120),
    mime: String(rawFile.mime || "application/octet-stream").slice(0, 80),
    size: Number(rawFile.size || 0),
    dataB64
  };
}

async function sendFileMessage(file, { voiceMs = 0 } = {}) {
  if (!activePeerUin || !file || isGroupId(activePeerUin)) return;
  const targetPeer = activePeerUin;
  const burn = burnNext;
  showFeedback(dom.composerFeedback, "");
  if (burn && !voiceMs && !isBurnImage(file.type) && !isCompressiblePhotoFile(file)) {
    showFeedback(dom.composerFeedback, "閱後即焚只能傳文字、照片和語音。要傳這個檔案，請先關掉閱後即焚。", "error");
    return;
  }

  const isTrustedWs = Boolean(state.contacts[targetPeer]?.trustedWorkspace);
  const wsMeta = isTrustedWs ? state.workspaces?.[targetPeer] || null : null;
  const wsChannel = wsMeta ? (wsMeta.activeChannel || "general") : null;
  const p2pOpen = !isTrustedWs && isTrustedForP2P(targetPeer) && p2pPeers.get(targetPeer)?.dc?.readyState === "open";
  const maxBytes = p2pOpen ? P2P_FILE_LIMIT : RELAY_FILE_LIMIT;

  let sendBlob = file;
  let sendName = file.name || "attachment";
  let sendMime = file.type || "application/octet-stream";
  let sendSize = file.size;
  let wasAutoCompressed = false;

  if (file.size > maxBytes) {
    if (isCompressiblePhotoFile(file) && file.size <= 45 * 1024 * 1024) {
      try {
        showFeedback(dom.composerFeedback, "正在本機將大張照片壓縮為清晰畫質並加密傳送...");
        const compressed = await compressPhotoForMaxBytes(file, maxBytes);
        sendBlob = compressed.blob;
        sendName = compressed.name;
        sendMime = compressed.mime;
        sendSize = compressed.size;
        wasAutoCompressed = true;
      } catch {
        showFeedback(
          dom.composerFeedback,
          isTrustedWs
            ? `照片大小為 ${formatBytes(file.size)}，無法自動壓至多頻道工作區單檔上限（${formatBytes(maxBytes)}）以內；大型原圖請改與同事一對一熟人 P2P 直連傳送（上限 25 MB）。`
            : `照片大小為 ${formatBytes(file.size)}，無法自動壓至目前${p2pOpen ? "P2P 直連" : "密封中繼"}上限（${formatBytes(maxBytes)}）以內。${p2pOpen ? "" : "互加熟人建立 P2P 直連後可傳送 25 MB 原圖與大檔。"}`,
          "error"
        );
        return;
      }
    } else {
      showFeedback(
        dom.composerFeedback,
        isTrustedWs
          ? `檔案大小為 ${formatBytes(file.size)}，多頻道工作區單檔上限為 ${formatBytes(maxBytes)}（照片會自動壓縮）；大型檔案請改與同事一對一熟人 P2P 直連傳送（上限 25 MB）。`
          : `檔案大小為 ${formatBytes(file.size)}，目前${p2pOpen ? "P2P 直連" : "密封中繼"}單檔上限為 ${formatBytes(maxBytes)}。${p2pOpen ? "" : "雙方互列熟人且同時在線建立 P2P 直連後，單檔上限可達 25 MB。"}`,
        "error"
      );
      return;
    }
  }

  try {
    const dataB64 = await readFileAsBase64(sendBlob);
    await waitForRelay(targetPeer);
    const packetId = randomId(10);
    const filePayload = {
      name: sendName,
      mime: sendMime,
      size: sendSize,
      dataB64,
      ...(voiceMs ? { voiceMs: Math.round(voiceMs) } : {})
    };

    const { ts, via } = await sendSealedPacket(targetPeer, {
      kind: burn ? "note" : "file",
      body: burn ? { text: BURN_FALLBACK_TEXT, burn: { file: filePayload } } : wsChannel ? { ...filePayload, channel: wsChannel } : filePayload,
      id: packetId,
      ephemeral: false,
      forceRelay: isTrustedWs
    });

    if (via === "relay") {
      pendingRelayReqs.set(packetId, { peerUin: targetPeer, msgId: packetId });
    }

    appendOrUpdateMessage(targetPeer, {
      id: packetId,
      dir: "out",
      kind: "file",
      file: filePayload,
      ...(burn ? { burn: {} } : {}),
      ...(wsChannel
        ? {
            wsChannel,
            wsSenderUin: state.identity.id,
            wsSenderNick: sanitizeNick(state.profile.nick) || `#${state.identity.id}`
          }
        : {}),
      ts,
      via,
      delivery: via === "p2p" ? "p2p" : "sending"
    });
    if (via === "p2p") shareMessageWithOwnDevices(targetPeer, packetId);
    if (burn && activePeerUin === targetPeer) setBurnMode(false);
    await persistState();
    showFeedback(dom.composerFeedback, "");
    if (wasAutoCompressed) {
      showToast(`已於本機自動壓縮照片（${formatBytes(file.size)} → ${formatBytes(sendSize)}）並加密送出`, {
        variant: "success"
      });
    }
    playNoteTick();
  } catch (err) {
    showFeedback(dom.composerFeedback, err.message || "附件傳送失敗。", "error");
  }
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("讀取本機檔案失敗。"));
    reader.readAsDataURL(file);
  });
}

function sendLiveTypingSignal(peerUin, preview, active) {
  if (!peerUin || !state.contacts[peerUin]) return;
  if (!isPeerOnline(peerUin) && p2pPeers.get(peerUin)?.dc?.readyState !== "open") return;
  sendSealedPacket(peerUin, {
    kind: "typing",
    body: { preview: preview.slice(0, 240), active: Boolean(active) },
    ephemeral: true
  }).catch(() => {});
}

/* ==========================================================================
   Close Friends VIP Direct Presence (Invisible Mode)
   ========================================================================== */

async function broadcastVipPresenceToCloseFriends(specificUin = null) {
  if (!state.identity || state.identity.isGuest) return;
  if (state.presence.status !== "invisible") return;
  if (!wsAuthed) return;

  const targets = specificUin
    ? [state.contacts[specificUin]].filter(Boolean)
    : Object.values(state.contacts).filter((c) => c.tier === "close" && !c.isBot);

  for (const friend of targets) {
    if (!friend || friend.tier !== "close" || friend.isGuest) continue;
    try {
      const exp = Date.now() + 6 * 60 * 60 * 1000;
      const sig = await signText(
        `vip-relay:${state.identity.id}:${friend.uin}:${exp}`,
        getSigningKey(state.identity)
      );
      await sendSealedPacket(friend.uin, {
        kind: "presence-direct",
        body: {
          status: "vip-online",
          statusText: state.presence.statusText || "只對摯友亮燈",
          vipPass: { exp, sig }
        },
        ephemeral: true,
        forceRelay: true
      });
    } catch {
      // Ignore individual peer delivery failure
    }
  }
}

async function broadcastKeyRotatedToContacts() {
  if (!state.identity || state.identity.isGuest || !wsAuthed) return;
  const isInvisible = state.presence.status === "invisible";
  const targets = Object.values(state.contacts).filter((c) => {
    if (!c || c.isGuest || !c.encPub || state.blockedUins?.[c.uin]) return false;
    // Protect invisible privacy: when invisible, ONLY notify Close Friends ("close")
    if (isInvisible && c.tier !== "close") return false;
    return true;
  });

  for (const peer of targets) {
    try {
      await sendSealedPacket(peer.uin, {
        kind: "key-rotated",
        body: { ts: Date.now() },
        ephemeral: false,
        forceRelay: true
      });
    } catch {
      // Non-fatal per contact
    }
  }
  if (isInvisible) return;
  const told = new Set(targets.map((c) => c.uin));
  for (const g of Object.values(state.groups)) {
    if (g.me.st !== "joined") continue;
    for (const uin of currentMembers(g)) {
      if (uin === state.identity.id || told.has(uin) || state.blockedUins?.[uin]) continue;
      told.add(uin);
      await sendGroupPacket(uin, "group-rekey", { gid: g.id }).catch(() => {});
    }
  }
}

/* ==========================================================================
   小群組：每則訊息替每位成員各加密一份，名單由群主的裝置保管並送出
   ========================================================================== */

/** 我認識的人：我加的、我分過類的、或我回過他訊息。光是他傳訊息給我不算 */
function isKnownContact(uin) {
  const c = state.contacts[uin];
  if (!c || c.isGuest || c.isBot) return false;
  return c.tier !== "other" || Boolean(c.addedByMe) || (state.chats[uin] || []).some((m) => m.dir === "out");
}

/** 還不認識的人發來的邀請先收著不顯示，等我回過他或加他好友才會出現 */
const groupOf = (id) => {
  const g = state.groups?.[id];
  return g && !g.hiddenAt && (g.me.st !== "invited" || isKnownContact(g.owner)) ? g : null;
};
const hasChat = (id) => Boolean(id && (state.contacts[id] || groupOf(id)));
const isGroupOwner = (g) => Boolean(g && g.owner === state.identity?.id);
const nextRosterAt = (g) => Math.max(Date.now(), rosterRev(g) + 1);
const isStealth = () => state.presence.status === "invisible";
const isWipedGroupMessage = (id, msg) => Boolean(state.groups?.[id]?.hiddenAt && Number(msg?.ts || 0) <= state.groups[id].hiddenAt);

/** 群友的公鑰與暱稱；有加好友就用通訊錄那份 */
function groupPeer(uin) {
  const contact = state.contacts[uin];
  return contact && !contact.isGuest && contact.encPub ? contact : state.groupPeers?.[uin] || null;
}

function groupMemberName(g, uin) {
  if (uin === state.identity?.id) return sanitizeNick(state.profile.nick) || `#${uin}`;
  return sanitizeNick(state.contacts[uin]?.nick) || sanitizeNick(state.groupPeers?.[uin]?.nick) || g?.roster[uin]?.nick || `#${uin}`;
}

const groupMemberLabel = (g, uin) => {
  const name = groupMemberName(g, uin);
  return name === `#${uin}` ? name : `${name} #${uin}`;
};

/** 記住群友的公鑰（第一次以伺服器目錄為準，之後只接受有簽章鏈的換鑰） */
function rememberGroupPeer(uin, { signPub, encPub, nick }) {
  const contact = state.contacts[uin];
  if (contact && !contact.isGuest && (contact.signPub !== signPub || contact.encPub !== encPub)) {
    contact.signPub = signPub;
    contact.encPub = encPub;
    closePeerP2P(uin);
  }
  state.groupPeers[uin] = { uin, signPub, encPub, nick: sanitizeNick(nick) || state.groupPeers[uin]?.nick || "" };
}

async function refreshGroupPeers(uins) {
  const list = [...new Set(uins)].filter((u) => u !== state.identity?.id);
  for (let i = 0; i < list.length; i += 100) {
    const res = await apiFetch("/api/lookup-batch", { method: "POST", body: { uins: list.slice(i, i + 100) } });
    for (const [uin, acc] of Object.entries(res.accounts || {})) {
      if (!acc?.signPub || !acc.encPub) continue;
      const known = groupPeer(uin);
      if (
        known && (known.signPub !== acc.signPub || known.encPub !== acc.encPub) &&
        !(await verifyRotationChain(uin, known.signPub, known.encPub, acc.signPub, acc.encPub, acc.rotationChain))
      ) continue;
      rememberGroupPeer(uin, acc);
    }
  }
}

async function ensureGroupPeers(uins) {
  const missing = uins.filter((u) => !groupPeer(u));
  if (missing.length) await refreshGroupPeers(missing);
}

/* ---------- 傳送 ---------- */

const pendingGroupAcks = new Map(); // reqId -> (結果) => void
let groupSlotAt = 0;

/** 伺服器每秒最多收 35 包，群組最多用掉 25 包 */
async function takeGroupSlot() {
  const now = Date.now();
  groupSlotAt = Math.max(now, groupSlotAt + 40);
  if (groupSlotAt > now) await new Promise((r) => setTimeout(r, groupSlotAt - now));
}

function groupPassFor(uin) {
  let best = null;
  for (const g of Object.values(state.groups)) {
    const p = g.passes[uin];
    if (p && p.exp > Date.now() && !(best?.exp >= p.exp)) best = p;
  }
  return best;
}

/** 送給一位群友，回傳中繼站的結果（live、queued、quota_exceeded…；斷線是 unsent） */
async function sendGroupPacket(uin, kind, body, { id = null } = {}) {
  const peer = groupPeer(uin);
  if (!peer?.encPub) return "unsent";
  const seal = await sealEnvelope({
    senderIdentity: { ...state.identity, nick: sanitizeNick(state.profile.nick) || getUinLabel(state.identity.id) },
    recipientId: uin,
    recipientEncPubX: peer.encPub,
    packet: { id, kind, body }
  });
  await takeGroupSlot();
  if (!ws || ws.readyState !== WebSocket.OPEN || !wsAuthed) return "unsent";
  const reqId = `grp-${randomId(9)}`;
  const vip = peerVipPasses.get(uin);
  const groupPass = groupPassFor(uin);
  return new Promise((resolve) => {
    const done = (outcome) => {
      clearTimeout(timer);
      pendingGroupAcks.delete(reqId);
      resolve(outcome);
    };
    const timer = setTimeout(() => done("unsent"), 20000);
    pendingGroupAcks.set(reqId, done);
    ws.send(JSON.stringify({
      type: "relay", reqId, to: uin, ephemeral: false, seal,
      ...(groupPass ? { groupPass } : {}),
      ...(vip && Number(vip.exp) > Date.now() ? { vipPass: vip } : {})
    }));
  });
}

function failPendingGroupAcks() {
  for (const done of [...pendingGroupAcks.values()]) done("unsent");
}

async function deliverGroupMessage(gid, msgId, uins) {
  const find = () => (state.chats[gid] || []).find((m) => m.id === msgId);
  const mark = (uin, st) => {
    const msg = find();
    if (!msg?.to) return;
    msg.to[uin] = st;
    repaintMessage(gid, msg);
  };
  for (const uin of uins) mark(uin, "sending");
  await ensureGroupPeers(uins).catch(() => {});
  const msg = find();
  const g = groupOf(gid);
  if (!msg || !g) return;
  const body = { gid, rev: rosterRev(g), text: msg.text, sentAt: msg.ts };
  await Promise.all(uins.map(async (uin) => {
    const outcome = await sendGroupPacket(uin, "group-msg", body, { id: msgId }).catch(() => "unsent");
    mark(uin, outcome);
  }));
  shareMessageWithOwnDevices(gid, msgId);
  await persistState();
}

async function sendGroupText(gid, rawText) {
  const g = groupOf(gid);
  const text = String(rawText || "").trim();
  if (!text || g?.me.st !== "joined") return false;
  if (text.length > GROUP_TEXT_MAX) {
    showFeedback(dom.composerFeedback, `群組訊息一則最多 ${GROUP_TEXT_MAX} 個字，請分成幾則傳。`, "error");
    return false;
  }
  const targets = currentMembers(g).filter((u) => u !== state.identity.id);
  if (!targets.length) {
    showFeedback(dom.composerFeedback, "還沒有人加入，等有人接受邀請再傳。", "error");
    return false;
  }
  if (waitingForRelay) return false;
  await waitForRelay(gid);
  if (!wsAuthed) {
    showFeedback(dom.composerFeedback, "尚未連線至中繼伺服器，請稍候再試。", "error");
    return false;
  }
  showFeedback(dom.composerFeedback, "");
  const id = randomId(10);
  appendOrUpdateMessage(gid, {
    id, dir: "out", kind: "note", text, ts: Date.now(), via: "relay",
    to: Object.fromEntries(targets.map((u) => [u, "sending"]))
  });
  composerDrafts.delete(gid);
  await persistState();
  playNoteTick();
  // 順便續簽通行證：一直隱身的人只有這時候有機會續
  deliverGroupMessage(gid, id, targets).then(() => flushGroupWork({ acted: gid })).catch(() => {});
  return true;
}

/** 只重送給還在群裡、上次沒收到的人；同一則訊息對方不會看到兩次 */
function resendGroupMessage(gid, msg) {
  const g = groupOf(gid);
  if (g?.me.st !== "joined") return;
  const members = new Set(currentMembers(g));
  const failed = failedGroupTargets(msg).filter((u) => members.has(u));
  if (failed.length) deliverGroupMessage(gid, msg.id, failed).catch(() => {});
  else showToast("沒收到的人已經不在群組裡了");
}

function failedGroupTargets(msg) {
  const stale = Date.now() - Number(msg.ts || 0) > 60000 && pendingGroupAcks.size === 0;
  return Object.keys(msg.to || {}).filter((u) => isGroupSendFailed(msg.to[u]) || (stale && msg.to[u] === "sending"));
}

/* ---------- 名單的維護 ---------- */

let groupWork = Promise.resolve();
const groupSyncAskedAt = new Map();

function markGroupDirty(g, uins) {
  for (const uin of uins) if (uin !== state.identity.id && g.roster[uin]) g.dirty[uin] = true;
}

const joinedOthers = (g) => membersIn(g, "joined").filter((u) => u !== state.identity.id);

function addGroupNotice(gid, key, text) {
  const id = `sys-${key}`;
  if ((state.chats[gid] || []).some((m) => m.id === id)) return;
  appendOrUpdateMessage(gid, { id, dir: "in", kind: "sys", text, ts: Date.now() });
}

const groupMemberKey = (g, uin, what) => `${uin}-${g.roster[uin]?.iid || ""}-${what}`;

async function signGroupPass(uin) {
  const exp = Date.now() + GROUP_PASS_TTL_MS;
  return { exp, sig: await signText(`group-relay:${state.identity.id}:${uin}:${exp}`, getSigningKey(state.identity)) };
}

/** 替還沒有、快到期、或換鑰後失效的成員重簽通行證 */
async function makeGroupPasses(g, { all = false } = {}) {
  const key = String(state.identity.signPub).slice(0, 12);
  const fresh = {};
  for (const uin of Object.keys(g.roster)) {
    if (uin === state.identity.id || g.roster[uin].st === "gone") continue;
    const had = g.issued[uin];
    if (!all && had?.key === key && had.exp - Date.now() > GROUP_PASS_RENEW_MS) continue;
    fresh[uin] = await signGroupPass(uin);
  }
  return { fresh, issued: Object.fromEntries(Object.entries(fresh).map(([u, p]) => [u, { exp: p.exp, key }])) };
}

/**
 * 把該送的都送掉：名單、入群回覆、退出通知、通行證。沒送成的留著，下次連線再試。
 * 隱身時不自動送，免得別人從回應看出你在線。自己在某個群組發言或按了什麼（acted），
 * 那個群組本來就知道你在，就只送那一個群組的。
 */
function flushGroupWork({ acted = null } = {}) {
  groupWork = groupWork.then(() => runGroupWork(acted)).catch(() => {});
  return groupWork;
}

async function runGroupWork(acted) {
  if (!state.identity || state.identity.isGuest || !wsAuthed || (isStealth() && !acted)) return;
  let changed = false;
  for (const gid of isStealth() ? [acted] : Object.keys(state.groups)) {
    let g = state.groups[gid];
    if (g.me.tell) {
      await ensureGroupPeers([g.owner]).catch(() => {});
      let outcome;
      if (g.me.st === "accepting") {
        const { fresh, issued } = await makeGroupPasses(g, { all: true });
        outcome = await sendGroupPacket(g.owner, "group-accept", { gid, iid: g.me.iid, passes: fresh });
        g = state.groups[gid];
        Object.assign(g.issued, issued);
      } else {
        outcome = await sendGroupPacket(g.owner, "group-leave", { gid, iid: g.me.iid });
        g = state.groups[gid];
      }
      if (!isGroupSendFailed(outcome)) delete g.me.tell;
      changed = true;
    }
    if (g.me.st === "joined" && !g.closedAt) {
      const { fresh, issued } = await makeGroupPasses(g);
      g = state.groups[gid];
      if (Object.keys(fresh).length) {
        changed = true;
        Object.assign(g.issued, issued);
        if (isGroupOwner(g)) {
          for (const [uin, pass] of Object.entries(fresh)) (g.relayPasses[uin] ||= {})[state.identity.id] = pass;
          markGroupDirty(g, Object.keys(fresh).filter((u) => g.roster[u]?.st === "joined"));
        } else {
          await ensureGroupPeers(Object.keys(fresh)).catch(() => {});
          await sendGroupPacket(g.owner, "group-pass", { gid, passes: fresh });
          for (const uin of Object.keys(fresh)) {
            // 還沒接受邀請的人由群主代轉，不直接打擾
            if (uin !== g.owner && state.groups[gid].roster[uin]?.st === "joined") {
              await sendGroupPacket(uin, "group-pass", { gid, passes: { [uin]: fresh[uin] } });
            }
          }
          g = state.groups[gid];
        }
      }
    }
    if (isGroupOwner(g) && Object.keys(g.dirty).length) {
      // 新加入的人排最後：其他人先知道他，他一開口才認得
      const order = Object.keys(g.dirty).sort((a, b) => (g.roster[a]?.at || 0) - (g.roster[b]?.at || 0));
      await ensureGroupPeers(order).catch(() => {});
      for (const uin of order) {
        g = state.groups[gid];
        const entry = g.roster[uin];
        if (!entry || (entry.st === "gone" && Date.now() - entry.at > GROUP_PASS_TTL_MS)) {
          delete g.dirty[uin];
          continue;
        }
        const rev = rosterRev(g);
        const passes = entry.st === "gone" ? {} : mergePasses(g.relayPasses[uin]);
        const outcome = await sendGroupPacket(uin, entry.st === "invited" ? "group-invite" : "group-state", { ...rosterFor(g, uin), passes });
        g = state.groups[gid];
        if (!isGroupSendFailed(outcome) && rosterRev(g) === rev) delete g.dirty[uin];
        changed = true;
      }
    }
  }
  if (changed) await persistState();
}

/** 連線後：先讓離線信處理完，再補公鑰、補問名單、補送沒送成的 */
function scheduleGroupCatchUp() {
  if (state.identity?.isGuest || !Object.keys(state.groups || {}).length) return;
  setTimeout(async () => {
    if (!wsAuthed || !state.identity || state.identity.isGuest) return;
    const now = Date.now();
    const live = Object.values(state.groups).filter((g) => ["accepting", "joined"].includes(g.me.st) && !g.closedAt);
    await refreshGroupPeers(live.flatMap((g) => [g.owner, ...Object.keys(g.roster).filter((u) => g.roster[u].st !== "gone")])).catch(() => {});
    if (!isStealth()) {
      for (const { id } of live) {
        const g = state.groups[id];
        if (!g) continue;
        if (g.me.st === "accepting") {
          if (now - g.syncAt > 60 * 60 * 1000) {
            g.me.tell = true;
            g.syncAt = now;
          }
        } else if (isGroupOwner(g)) {
          // 離線信只留 24 小時，還沒回覆的邀請隔天再補一次，最多兩週
          if (now - g.syncAt > 20 * 60 * 60 * 1000) {
            markGroupDirty(g, membersIn(g, "invited").filter((u) => now - g.roster[u].at < 14 * 24 * 60 * 60 * 1000));
            g.syncAt = now;
          }
        } else if (g.held.length || now - g.syncAt > 12 * 60 * 60 * 1000) {
          await askGroupOwner(id);
        }
      }
    }
    await persistState();
    flushGroupWork();
  }, 1500);
}

/** 我手上的名單可能舊了，請群主補一份 */
async function askGroupOwner(gid) {
  const g = state.groups[gid];
  if (!g || isGroupOwner(g) || isStealth() || Date.now() - (groupSyncAskedAt.get(gid) || 0) < 60000) return;
  groupSyncAskedAt.set(gid, Date.now());
  await ensureGroupPeers([g.owner]).catch(() => {});
  const outcome = await sendGroupPacket(g.owner, "group-sync", { gid, rev: rosterRev(g) }).catch(() => "unsent");
  if (!isGroupSendFailed(outcome) && state.groups[gid]) state.groups[gid].syncAt = Date.now();
}

/* ---------- 使用者的動作 ---------- */

async function saveGroupChange(gid) {
  await persistState();
  sendToOwnDevices({ op: "groups", groups: { [gid]: state.groups[gid] }, peers: state.groupPeers });
  renderRoster();
  if (activePeerUin === gid) {
    if (groupOf(gid)) {
      renderChatHeader();
      renderChatTimeline();
    } else {
      activePeerUin = null;
      mobileStageOpen = false;
      switchNav("chat");
    }
  }
  flushGroupWork({ acted: gid });
}

const invitableContacts = (g = null) =>
  Object.values(state.contacts).filter(
    (c) => !c.isGuest && !c.isBot && !c.trustedWorkspace && !c.publicProfile?.house && (!g || !g.roster[c.uin] || g.roster[c.uin].st === "gone")
  );

function inviteToGroup(g, uins) {
  const room = GROUP_MAX_MEMBERS - activeCount(g.roster);
  if (uins.length > room) throw new Error(`群組最多 ${GROUP_MAX_MEMBERS} 個人，現在還能邀 ${room} 位。`);
  for (const uin of uins) {
    g.roster[uin] = { st: "invited", iid: randomId(9), at: nextRosterAt(g), nick: "" };
    g.dirty[uin] = true;
    delete g.issued[uin];
  }
  markGroupDirty(g, joinedOthers(g)); // 讓成員先替新人簽好通行證
}

async function createGroup(name, uins) {
  if (Object.values(state.groups).filter((g) => !g.hiddenAt).length >= MAX_GROUPS) throw new Error(`最多 ${MAX_GROUPS} 個群組，請先刪掉不用的。`);
  const now = Date.now();
  const self = state.identity.id;
  const iid = randomId(9);
  const g = cleanGroup({
    id: `grp:${self}-${randomId(9)}`, owner: self, name, nameAt: now, createdAt: now, syncAt: now,
    roster: { [self]: { st: "joined", iid, at: now, nick: sanitizeNick(state.profile.nick) } },
    me: { st: "joined", iid, at: now }
  });
  inviteToGroup(g, uins);
  state.groups[g.id] = g;
  addGroupNotice(g.id, "created", "你建立了這個群組，對方接受邀請後就會加入");
  await saveGroupChange(g.id);
  return g.id;
}

async function removeGroupMember(gid, uin) {
  const g = state.groups[gid];
  if (!isGroupOwner(g) || !g.roster[uin] || g.roster[uin].st === "gone") return;
  const wasJoined = g.roster[uin].st === "joined";
  g.roster[uin] = { ...g.roster[uin], st: "gone", at: nextRosterAt(g) };
  delete g.relayPasses[uin];
  delete g.passes[uin];
  markGroupDirty(g, [uin, ...joinedOthers(g)]);
  if (wasJoined) addGroupNotice(gid, groupMemberKey(g, uin, "left"), `${groupMemberLabel(g, uin)} 離開了群組`);
  await saveGroupChange(gid);
}

async function answerGroupInvite(gid, accept) {
  const g = groupOf(gid);
  if (g?.me.st !== "invited") return;
  const now = Date.now();
  g.me = { ...g.me, st: accept ? "accepting" : "declined", at: now, tell: true };
  g.syncAt = now;
  if (!accept) hideGroup(g);
  await saveGroupChange(gid);
}

function hideGroup(g) {
  g.hiddenAt = Date.now();
  g.unread = 0;
  delete state.chats[g.id];
  unreadMap.delete(g.id);
  composerDrafts.delete(g.id);
}

/** 群主按的是解散，其他人是退出 */
async function quitGroup(gid) {
  const g = groupOf(gid);
  if (!g || !["accepting", "joined"].includes(g.me.st)) return;
  const others = currentMembers(g).filter((u) => u !== state.identity.id);
  if (isGroupOwner(g)) {
    g.closedAt = nextRosterAt(g);
    g.me = { ...g.me, st: "left", at: Date.now() };
    markGroupDirty(g, Object.keys(g.roster).filter((u) => g.roster[u].st !== "gone"));
    addGroupNotice(gid, "closed", "你解散了這個群組");
  } else {
    g.me = { ...g.me, st: "left", at: Date.now(), tell: true };
    addGroupNotice(gid, `${g.me.iid}-quit`, "你退出了這個群組");
    // 群主不在線時名單不會馬上更新，所以也直接告訴其他人別再傳給我
    for (const uin of others.filter((u) => u !== g.owner)) {
      sendGroupPacket(uin, "group-leave", { gid, iid: g.me.iid }).catch(() => {});
    }
  }
  await saveGroupChange(gid);
}

/* ---------- 收到群組封包 ---------- */

async function handleGroupPacket(inner, account, { replay = false } = {}) {
  const from = String(inner.from);
  const body = inner.body && typeof inner.body === "object" ? inner.body : {};
  const gid = String(body.gid || "");
  if (inner.senderType !== "citizen" || state.identity.isGuest || !isGroupId(gid)) return "permanent_reject";
  const self = state.identity.id;
  let g = state.groups[gid] || null;

  // 沒有群組、又不是熟人發來的邀請，一律不理，也不留下任何資料
  if (!g && inner.kind !== "group-invite" && inner.kind !== "group-state") return "permanent_reject";
  if (g && from !== g.owner && !g.roster[from] && inner.kind !== "group-msg") return "permanent_reject";
  if (!replay && (g || state.contacts[from])) rememberGroupPeer(from, account || { signPub: inner.fromSignPub, encPub: inner.fromEncPub, nick: inner.fromNick });
  if (state.groupPeers[from] && sanitizeNick(inner.fromNick) && inner.fromNick !== `#${from}`) state.groupPeers[from].nick = sanitizeNick(inner.fromNick);

  if (inner.usedRetiredEncPub && !isStealth() && Date.now() - (keyRotatedReplyCooldown.get(from) || 0) > 60000 && g) {
    keyRotatedReplyCooldown.set(from, Date.now());
    sendGroupPacket(from, "group-rekey", { gid }).catch(() => {});
  }

  switch (inner.kind) {
    case "group-invite":
    case "group-state": {
      if (!isGroupIdOf(gid, from)) return "permanent_reject";
      const mine = cleanRoster(body.roster)[self];
      const isNew = Boolean(mine) && mine.st !== "gone" && !cleanTimeClosed(body) &&
        (!g || (g.me.iid !== mine.iid && mine.at > (g.roster[self]?.at || 0)));
      if (isNew) {
        const contact = state.contacts[from];
        const known = isKnownContact(from);
        // 認識與不認識的分開算，陌生人塞不掉朋友的邀請
        const waiting = Object.values(state.groups).filter((x) => x.me.st === "invited" && !x.hiddenAt && isKnownContact(x.owner) === known);
        if (!contact || contact.isGuest || contact.isBot || waiting.length >= MAX_PENDING_GROUP_INVITES) return "permanent_reject";
        if (!known && waiting.some((x) => x.owner === from && x.id !== gid)) return "permanent_reject";
        const fresh = cleanGroup({
          id: gid, owner: from, name: body.name, createdAt: body.createdAt,
          me: { st: "invited", iid: mine.iid, at: Date.now() }
        });
        const applied = fresh && applyOwnerState(fresh, body, self);
        if (!applied) return "permanent_reject";
        g = applied.group;
        g.passes = cleanPasses(body.passes);
        state.groups[gid] = g;
        if (!known) break;
        if (!isViewingChat(gid)) incrementUnread(gid);
        showToast(`${groupMemberLabel(g, from)} 邀請你加入群組「${g.name}」`, {
          variant: "accent", actionLabel: "查看", onAction: () => selectPeerChat(gid)
        });
        notifyBackgroundSignal("TCQ 群組邀請", "有人邀請你加入群組，點開即可檢視。", gid);
        break;
      }
      if (!g) return "permanent_reject";
      const was = g;
      const applied = applyOwnerState(g, body, self);
      if (!applied) return "permanent_reject";
      g = applied.group;
      g.passes = mergePasses(was.passes, cleanPasses(body.passes));
      // 我已經退出或婉拒，群主那邊還留著：再告訴他一次
      if (["left", "declined"].includes(g.me.st) && g.roster[self]?.iid === g.me.iid && g.roster[self].st !== "gone") g.me.tell = true;
      state.groups[gid] = g;
      if (was.me.st === "accepting" && g.me.st === "joined") {
        addGroupNotice(gid, `${g.me.iid}-in`, "你加入了群組");
        playOnlineChime();
      } else if (was.me.st === "joined" && g.me.st === "joined") {
        for (const uin of applied.joined) addGroupNotice(gid, groupMemberKey(g, uin, "in"), `${groupMemberLabel(g, uin)} 加入了群組`);
        for (const uin of applied.left) addGroupNotice(gid, groupMemberKey(was, uin, "left"), `${groupMemberLabel(was, uin)} 離開了群組`);
        if (g.name !== was.name) addGroupNotice(gid, `name-${g.nameAt}`, `群組改名為「${g.name}」`);
      }
      if (g.me.st === "removed" && was.me.st !== "removed") {
        if (was.me.st === "invited") hideGroup(g);
        else addGroupNotice(gid, `${g.me.iid}-out`, g.closedAt ? "群主解散了這個群組" : "你已經被移出這個群組");
      }
      ensureGroupPeers(currentMembers(g)).catch(() => {});
      flushGroupWork();
      break;
    }

    case "group-accept": {
      const entry = g.roster[from];
      if (!isGroupOwner(g) || !entry) return "permanent_reject";
      if (entry.iid === body.iid && entry.st === "invited" && !g.closedAt) {
        g.roster[from] = { ...entry, st: "joined", at: nextRosterAt(g), nick: sanitizeNick(inner.fromNick) };
        markGroupDirty(g, joinedOthers(g));
        addGroupNotice(gid, groupMemberKey(g, from, "in"), `${groupMemberLabel(g, from)} 加入了群組`);
      }
      g.dirty[from] = true; // 不在名單上的也回一次，讓對方知道
      if (g.roster[from].st === "joined") storeRelayedPasses(g, from, body.passes);
      flushGroupWork();
      break;
    }

    case "group-leave": {
      const entry = g.roster[from];
      if (!entry || entry.iid !== body.iid || entry.st === "gone") break;
      const wasIn = currentMembers(g).includes(from);
      if (isGroupOwner(g)) {
        g.roster[from] = { ...entry, st: "gone", at: nextRosterAt(g) };
        delete g.dirty[from];
        delete g.relayPasses[from];
        markGroupDirty(g, joinedOthers(g));
        flushGroupWork();
      } else {
        g.leftIids[entry.iid] = Date.now();
      }
      if (wasIn) addGroupNotice(gid, groupMemberKey(g, from, "left"), `${groupMemberLabel(g, from)} 離開了群組`);
      break;
    }

    case "group-sync": {
      if (!isGroupOwner(g) || !g.roster[from]) return "permanent_reject";
      if (Number(body.rev) !== rosterRev(g) || g.roster[from].st !== "joined" || g.closedAt) g.dirty[from] = true;
      flushGroupWork();
      break;
    }

    case "group-pass": {
      if (!currentMembers(g).includes(from)) return "permanent_reject";
      storeRelayedPasses(g, from, body.passes);
      break;
    }

    case "group-msg": {
      const rev = Number(body.rev) || 0;
      if (!["accepting", "joined"].includes(g.me.st)) return "permanent_reject";
      const known = currentMembers(g).includes(from);
      if (g.me.st === "accepting" || (!known && rev > rosterRev(g))) {
        // 名單比訊息晚到：存進這台裝置，等群主的名單來了再處理，重新整理也不會不見
        const kept = holdMessage(g, { from, id: inner.id, ts: inner.ts, nick: sanitizeNick(inner.fromNick), rev, text: body.text, sentAt: body.sentAt });
        askGroupOwner(gid);
        if (!kept) return "transient_error";
        break;
      }
      if (!known) {
        if (isGroupOwner(g) && g.roster[from]) {
          g.dirty[from] = true; // 他還不知道自己已經不在群裡
          flushGroupWork();
        }
        return "permanent_reject";
      }
      if (rev > rosterRev(g)) askGroupOwner(gid);
      const text = String(body.text || "").slice(0, GROUP_TEXT_MAX);
      if (!text) return "permanent_reject";
      const sentAt = Number(body.sentAt);
      const accepted = appendOrUpdateMessage(gid, {
        id: `${from}.${inner.id}`, dir: "in", kind: "note", text, via: "relay",
        ts: sentAt <= inner.ts && inner.ts - sentAt < GROUP_RESEND_WINDOW_MS ? sentAt : inner.ts,
        gFrom: from, gNick: groupMemberName(g, from)
      });
      if (!accepted) return "duplicate";
      if (!isViewingChat(gid)) incrementUnread(gid);
      else if (ownDeviceCount > 1 && document.visibilityState === "visible" && document.hasFocus()) scheduleReadSync(gid);
      notifyBackgroundSignal("TCQ 群組訊息", "收到一則新的端對端加密群組訊息，點開即可檢視。", gid);
      break;
    }

    default:
      break;
  }

  if (!(await persistState())) return "transient_error";
  renderRoster();
  if (activePeerUin === gid && inner.kind !== "group-msg") {
    if (groupOf(gid)) {
      renderChatHeader();
      renderChatTimeline();
    } else {
      activePeerUin = null;
      switchNav("chat");
    }
  }
  if (inner.kind === "group-state") await releaseHeldMessages(gid);
  return "ok";
}

const cleanTimeClosed = (body) => Number(body.closedAt) > 0;
const isViewingChat = (id) => activePeerUin === id && currentNav === "chat";

function storeRelayedPasses(g, from, raw) {
  for (const [uin, pass] of Object.entries(cleanPasses(raw))) {
    if (uin === state.identity.id) g.passes = mergePasses(g.passes, { [from]: pass });
    else if (isGroupOwner(g) && g.roster[uin] && g.roster[uin].st !== "gone") {
      g.relayPasses[uin] = mergePasses(g.relayPasses[uin], { [from]: pass });
    }
  }
}

/** 別的分頁、別台裝置、雲端備份來的群組資料 */
function mergeGroupsFrom(groups, peers) {
  let changed = false;
  for (const raw of Object.values(groups && typeof groups === "object" ? groups : {}).slice(0, 200)) {
    const theirs = cleanGroup(raw);
    if (!theirs) continue;
    const merged = state.groups[theirs.id] ? mergeGroup(state.groups[theirs.id], theirs) : theirs;
    state.groups[theirs.id] = merged;
    if (merged.hiddenAt && state.chats[merged.id]) {
      state.chats[merged.id] = state.chats[merged.id].filter((m) => !isWipedGroupMessage(merged.id, m));
      if (!state.chats[merged.id].length) delete state.chats[merged.id];
    }
    changed = true;
  }
  for (const [uin, p] of Object.entries(cleanGroupPeers(peers))) if (!state.groupPeers[uin]) state.groupPeers[uin] = p;
  return changed;
}

/** 自己另一台裝置送來的。兩台各有對方沒有的變動時，群主要把合併後的名單再發一次給成員 */
async function mergeOwnDeviceGroups(groups, peers) {
  const shape = (g) => g && JSON.stringify([g.nameAt, g.closedAt, Object.keys(g.roster).sort().map((u) => [u, g.roster[u].st, g.roster[u].iid, g.roster[u].at])]);
  const before = Object.fromEntries(Object.entries(state.groups).map(([gid, g]) => [gid, shape(g)]));
  const changed = mergeGroupsFrom(groups, peers);
  for (const raw of Object.values(groups || {})) {
    const g = state.groups[raw?.id];
    if (!g) continue;
    if (isGroupOwner(g) && before[g.id] && ![before[g.id], shape(cleanGroup(raw))].includes(shape(g))) {
      markGroupDirty(g, Object.keys(g.roster).filter((u) => g.roster[u].st !== "gone"));
    }
    await releaseHeldMessages(g.id);
  }
  flushGroupWork();
  return changed;
}

/** 名單更新後，把先存著的訊息拿出來處理 */
async function releaseHeldMessages(gid) {
  for (const m of state.groups[gid] ? takeReadyMessages(state.groups[gid]) : []) {
    await handleGroupPacket({
      kind: "group-msg", senderType: "citizen", from: m.from, id: m.id, ts: m.ts, fromNick: m.nick,
      body: { gid, rev: m.rev, text: m.text, sentAt: m.sentAt }
    }, null, { replay: true });
  }
}

function cleanGroupPeers(raw) {
  const out = {};
  const key = /^[A-Za-z0-9_-]{43}$/;
  for (const [uin, p] of Object.entries(raw && typeof raw === "object" ? raw : {})) {
    if (/^\d{1,9}$/.test(uin) && key.test(String(p?.signPub || "")) && key.test(String(p?.encPub || ""))) {
      out[uin] = { uin, signPub: p.signPub, encPub: p.encPub, nick: sanitizeNick(p.nick) };
    }
  }
  return out;
}

/* ---------- 畫面 ---------- */

const GROUP_ICON = `<svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><path d="M15.5 5.2a3.2 3.2 0 0 1 0 5.6M17 13.8a5.5 5.5 0 0 1 3.5 5.2"/></svg>`;

function groupStatusText(g) {
  if (g.me.st === "invited") return "邀請你加入";
  if (g.me.st === "accepting") return "等群主上線後加入";
  if (g.me.st === "removed") return g.closedAt ? "已解散" : "你已不在群組裡";
  if (g.me.st === "left") return isGroupOwner(g) ? "已解散" : "已退出";
  const waiting = membersIn(g, "invited").length;
  return `${currentMembers(g).length} 人${waiting ? ` · ${waiting} 人未回覆` : ""}`;
}

function renderGroupDrawer(container) {
  if (state.identity?.isGuest || EMBED_UIN) return;
  const groups = Object.keys(state.groups).map(groupOf).filter(Boolean);
  const lastTs = (g) => Number(state.chats[g.id]?.at(-1)?.ts || g.me.at);
  groups.sort((a, b) => lastTs(b) - lastTs(a));
  const collapsed = Boolean(state.collapsedTiers.groups);

  const drawer = document.createElement("section");
  drawer.className = `tier-drawer group-drawer${collapsed ? " collapsed" : ""}`;
  drawer.setAttribute("role", "listitem");
  const header = document.createElement("button");
  header.type = "button";
  header.className = "tier-header";
  header.setAttribute("aria-expanded", String(!collapsed));
  header.innerHTML = `
    <span class="tier-header-left">
      <svg class="ico ico-sm tier-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
      <span>群組</span>
    </span>
    <span class="count-pill">${groups.length}</span>`;
  header.addEventListener("click", () => {
    state.collapsedTiers.groups = !state.collapsedTiers.groups;
    persistState();
    renderRoster();
  });

  const list = document.createElement("div");
  list.className = "tier-list";
  for (const g of groups) {
    const unread = unreadMap.get(g.id) || 0;
    const row = document.createElement("button");
    row.type = "button";
    row.className = `contact-row group-row${activePeerUin === g.id ? " active" : ""}`;
    row.innerHTML = `
      ${GROUP_ICON}
      <span class="contact-info">
        <span class="contact-name-line"><span class="contact-nick">${escapeHtml(g.name)}</span></span>
        <span class="contact-sub">${escapeHtml(groupStatusText(g))}</span>
      </span>
      <span class="contact-right">${unread > 0 ? `<span class="unread-pill">${unread}</span>` : ""}</span>`;
    row.addEventListener("click", () => selectPeerChat(g.id));
    list.appendChild(row);
  }
  const create = document.createElement("button");
  create.type = "button";
  create.className = "btn btn-sm btn-ghost group-create-btn";
  create.textContent = "＋ 建立群組";
  create.addEventListener("click", openCreateGroupDrawer);
  list.appendChild(create);
  drawer.append(header, list);
  container.appendChild(drawer);
}

function renderGroupHeader(g) {
  dom.chatPeerName.textContent = g.name;
  dom.chatPeerUin.textContent = "";
  dom.chatPeerStatusText.textContent = groupStatusText(g);
  dom.chatTransportBadge.textContent = "密封加密";
  dom.chatTransportBadge.classList.remove("p2p");
  dom.composerLimitHint.textContent = "群組目前只能傳文字";
}

function renderGroupTimeline(g) {
  const timeline = dom.chatTimeline;
  timeline.innerHTML = "";
  const note = document.createElement("div");
  note.className = "chat-security-note";
  note.textContent = "每則訊息都替每位成員各加密一份，伺服器看不到內容，也不存群組名稱和名單。新加入的人看不到之前的對話；不在線的人，訊息留 24 小時。";
  timeline.appendChild(note);

  if (g.me.st === "invited") {
    const card = document.createElement("div");
    card.className = "group-invite-card";
    const text = document.createElement("p");
    text.textContent = `${groupMemberLabel(g, g.owner)} 邀請你加入「${g.name}」`;
    const who = document.createElement("p");
    who.className = "field-hint";
    who.textContent = `群組裡有：${currentMembers(g).map((u) => groupMemberLabel(g, u)).join("、")}。加入後，成員會看到你的號碼和暱稱。`;
    const actions = document.createElement("div");
    actions.className = "group-invite-actions";
    const yes = document.createElement("button");
    yes.type = "button";
    yes.className = "btn btn-primary";
    yes.textContent = "加入";
    yes.addEventListener("click", () => answerGroupInvite(g.id, true));
    const no = document.createElement("button");
    no.type = "button";
    no.className = "btn";
    no.textContent = "不加入";
    no.addEventListener("click", () => answerGroupInvite(g.id, false));
    actions.append(yes, no);
    card.append(text, who, actions);
    timeline.appendChild(card);
  }
  for (const msg of state.chats[g.id] || []) timeline.appendChild(buildMessageElement(msg, g.id));
  timeline.scrollTop = timeline.scrollHeight;
}

function buildGroupNoticeElement(msg) {
  const row = document.createElement("div");
  row.className = "group-notice";
  row.dataset.msgId = msg.id;
  row.textContent = msg.text;
  return row;
}

function buildGroupDeliveryElement(gid, msg) {
  const failed = failedGroupTargets(msg);
  const { sending } = groupDelivery(msg.to);
  const el = document.createElement(failed.length ? "button" : "span");
  if (failed.length) {
    el.type = "button";
    el.className = "delivery-warn group-resend";
    el.textContent = `${failed.length} 人沒收到，按這裡重送`;
    el.title = failed.map((u) => groupMemberLabel(state.groups[gid], u)).join("、");
    el.addEventListener("click", () => resendGroupMessage(gid, msg));
  } else {
    el.textContent = sending ? "加密傳送中" : "已加密送出";
  }
  return el;
}

/** 按兩下才會執行，避免誤觸 */
function confirmTwice(btn, askText, run) {
  const label = btn.textContent;
  let timer = null;
  btn.addEventListener("click", () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      btn.disabled = true;
      run();
      return;
    }
    btn.textContent = askText;
    btn.classList.add("btn-danger");
    timer = setTimeout(() => {
      timer = null;
      btn.textContent = label;
      btn.classList.remove("btn-danger");
    }, 4000);
  });
}

function buildInvitePicker(contacts) {
  const box = document.createElement("div");
  box.className = "group-picker";
  if (!contacts.length) {
    const empty = document.createElement("p");
    empty.className = "field-hint";
    empty.textContent = "沒有可以邀的人。要先把對方加進通訊錄，對方也要有自己的號碼。";
    box.appendChild(empty);
  }
  for (const c of contacts) {
    const label = document.createElement("label");
    label.className = "group-pick";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.value = c.uin;
    const name = document.createElement("span");
    name.className = "contact-nick";
    name.textContent = getDisplayNick(c);
    const uin = document.createElement("span");
    uin.className = "contact-uin";
    uin.textContent = `#${c.uin}`;
    label.append(check, name, uin);
    box.appendChild(label);
  }
  return { box, picked: () => [...box.querySelectorAll("input:checked")].map((i) => i.value) };
}

function openCreateGroupDrawer() {
  if (state.identity?.isGuest) return;
  openDrawer("建立群組", (root) => {
    const sec = document.createElement("section");
    sec.className = "drawer-section";
    sec.innerHTML = `
      <form class="gate-form" data-role="group-create" novalidate>
        <div class="field">
          <label class="field-label" for="group-name-input">群組名稱</label>
          <input id="group-name-input" class="input" type="text" maxlength="${GROUP_NAME_MAX}" placeholder="例如 週五羽球" autocomplete="off">
        </div>
        <div class="field">
          <span class="field-label">邀請誰（連你最多 ${GROUP_MAX_MEMBERS} 人）</span>
          <p class="field-hint">對方要加過你，或回過你訊息，才會看到邀請。</p>
          <div data-role="picker"></div>
        </div>
        <div class="inline-feedback hidden" data-role="fb" role="status"></div>
        <button type="submit" class="btn btn-primary">建立並送出邀請</button>
      </form>`;
    root.appendChild(sec);
    const { box, picked } = buildInvitePicker(invitableContacts());
    sec.querySelector('[data-role="picker"]').appendChild(box);
    const fb = sec.querySelector('[data-role="fb"]');
    const btn = sec.querySelector('button[type="submit"]');
    sec.querySelector("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = cleanGroupName(sec.querySelector("#group-name-input").value);
      const uins = picked();
      if (!name) return showFeedback(fb, "先取個群組名稱。", "error");
      if (!uins.length) return showFeedback(fb, "至少選一個人。", "error");
      btn.disabled = true;
      try {
        const gid = await createGroup(name, uins);
        closeDrawer();
        selectPeerChat(gid);
      } catch (err) {
        showFeedback(fb, err.message || "建立失敗。", "error");
        btn.disabled = false;
      }
    });
  });
}

function openGroupDrawer(gid) {
  const g = groupOf(gid);
  if (!g) return;
  const owner = isGroupOwner(g) && g.me.st === "joined";
  openDrawer("群組成員", (root) => {
    const section = (title) => {
      const sec = document.createElement("section");
      sec.className = "drawer-section";
      if (title) {
        const h = document.createElement("h4");
        h.textContent = title;
        sec.appendChild(h);
      }
      root.appendChild(sec);
      return sec;
    };

    if (owner) {
      const sec = section("群組名稱");
      const form = document.createElement("form");
      form.className = "self-nick-row";
      form.innerHTML = `<label class="sr-only" for="group-rename-input">群組名稱</label>
        <input id="group-rename-input" class="input input-sm" type="text" maxlength="${GROUP_NAME_MAX}" autocomplete="off">
        <button type="submit" class="btn btn-sm">儲存</button>`;
      form.querySelector("input").value = g.name;
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const now = state.groups[gid];
        const name = cleanGroupName(form.querySelector("input").value);
        if (!name || name === now.name) return;
        now.nameAt = nextRosterAt(now);
        now.name = name;
        markGroupDirty(now, joinedOthers(now));
        addGroupNotice(gid, `name-${now.nameAt}`, `群組改名為「${name}」`);
        await saveGroupChange(gid);
        showToast("群組名稱已更新", { variant: "success" });
      });
      sec.appendChild(form);
    }

    const list = section(`成員（${currentMembers(g).length} 人）`);
    const members = [...currentMembers(g), ...(owner ? membersIn(g, "invited") : [])];
    for (const uin of members) {
      const row = document.createElement("div");
      row.className = "group-member-row";
      const name = document.createElement("span");
      name.className = "contact-nick";
      name.textContent = groupMemberName(g, uin);
      const code = document.createElement("span");
      code.className = "contact-uin";
      code.textContent = `#${uin}`;
      const tag = document.createElement("span");
      tag.className = "contact-sub";
      tag.textContent = [
        uin === g.owner ? "群主" : "", uin === state.identity.id ? "你" : "",
        g.roster[uin].st === "invited" ? "還沒回覆" : "", state.blockedUins?.[uin] ? "已封鎖，你看不到他的訊息" : ""
      ].filter(Boolean).join(" · ");
      row.append(name, code, tag);
      if (owner && uin !== g.owner) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-sm btn-ghost";
        btn.textContent = g.roster[uin].st === "invited" ? "取消邀請" : "移除";
        confirmTwice(btn, "確定？", async () => {
          await removeGroupMember(gid, uin);
          openGroupDrawer(gid);
        });
        row.appendChild(btn);
      }
      list.appendChild(row);
    }

    if (owner) {
      const sec = section("再邀請人");
      const { box, picked } = buildInvitePicker(invitableContacts(g));
      const fb = document.createElement("div");
      fb.className = "inline-feedback hidden";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-sm btn-primary";
      btn.textContent = "送出邀請";
      btn.addEventListener("click", async () => {
        const uins = picked();
        if (!uins.length) return showFeedback(fb, "先選要邀請的人。", "error");
        try {
          inviteToGroup(state.groups[gid], uins);
        } catch (err) {
          return showFeedback(fb, err.message, "error");
        }
        await saveGroupChange(gid);
        openGroupDrawer(gid);
      });
      sec.append(box, fb);
      if (box.querySelector("input")) sec.append(btn);
    }

    const end = section("");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-sm";
    btn.dataset.role = "group-end";
    if (["accepting", "joined"].includes(g.me.st)) {
      btn.textContent = isGroupOwner(g) ? "解散群組" : "退出群組";
      confirmTwice(btn, isGroupOwner(g) ? "確定解散？" : "確定退出？", async () => {
        await quitGroup(gid);
        closeDrawer();
      });
    } else {
      btn.textContent = "刪除這個群組和對話";
      confirmTwice(btn, "確定刪除？", async () => {
        hideGroup(state.groups[gid]);
        await saveGroupChange(gid);
        closeDrawer();
      });
    }
    end.appendChild(btn);
  });
}

/* ==========================================================================
   Incoming Sealed Envelope Handling (v2 Hardened)
   ========================================================================== */

async function handleIncomingSeal(seal, via = "relay", expectedP2pPeerUin = null, queuedAt = null) {
  if (!state.identity || !seal?.eph || !seal?.iv || !seal?.ct) return "permanent_reject";

  let fetchedCitizenAccount = null;
  let rotatedCitizenAccount = null;
  let shouldRegisterGuest = false;
  let keyMismatchUin = null;

  let inner;
  try {
    inner = await openEnvelope({
      seal,
      recipientIdentity: state.identity,
      referenceNow: queuedAt || Date.now(),
      resolveExpectedSignPub: async (candidate, senderType) => {
        const senderId = String(candidate.from || "");
        if (!senderId) throw new Error("empty_sender");

        // 自己的其他裝置：只接受以目前這把簽章鑰簽出、且經中繼送來的同步封包
        if (senderId === String(state.identity.id)) {
          if (via !== "relay" || candidate.kind !== "self-sync") throw new Error("unexpected_self_packet");
          return state.identity.signPub;
        }

        // Drop immediately if blocked (Fix #3 & #17)
        if (state.blockedUins?.[senderId]) {
          throw new Error("blocked_sender");
        }

        // Strict P2P channel binding (Fix #2)
        if (via === "p2p" && expectedP2pPeerUin && senderId !== expectedP2pPeerUin) {
          throw new Error("p2p_peer_mismatch");
        }

        // Never trust candidate.isGuest — strictly use senderType from classifyPeerId(candidate.from)
        if (senderType === "citizen") {
          const isGroupPacket = GROUP_KINDS.has(candidate.kind);
          // 群友第一次傳一對一也要對得上記住的公鑰，不能重新聽伺服器說的
          const existing = (isGroupPacket && groupPeer(senderId)) || state.contacts[senderId] || state.groupPeers[senderId];
          const joinsContacts = !isGroupPacket && !state.contacts[senderId];
          if (existing && !existing.isGuest && existing.signPub) {
            if (joinsContacts && countOtherCitizens() >= MAX_OTHER_CITIZEN_CONTACTS) throw new Error("other_citizen_cap_exceeded");
            if (existing.signPub !== candidate.fromSignPub) {
              // Verify cryptographically signed key rotation chain (6-arg binding BOTH signPub and encPub)
              const res = await apiFetch(`/api/lookup/${encodeURIComponent(senderId)}`);
              if (
                res.account?.signPub === candidate.fromSignPub &&
                res.account?.encPub === candidate.fromEncPub &&
                (await verifyRotationChain(
                  senderId,
                  existing.signPub,
                  existing.encPub,
                  res.account.signPub,
                  res.account.encPub,
                  res.account.rotationChain
                ))
              ) {
                rotatedCitizenAccount = res.account;
                if (joinsContacts) fetchedCitizenAccount = res.account;
                return res.account.signPub;
              }
              keyMismatchUin = senderId;
              return existing.signPub;
            }
            // Even when signPub matches, strictly reject any unauthorized encPub swap (R3 High #1)
            if (existing.encPub && candidate.fromEncPub !== existing.encPub) {
              keyMismatchUin = senderId;
              throw new Error("enc_pub_mismatch");
            }
            if (joinsContacts) fetchedCitizenAccount = (await apiFetch(`/api/lookup/${encodeURIComponent(senderId)}`)).account;
            return existing.signPub;
          }

          // Unknown citizen: independent cap from guests — NEVER blocked by guest floods (Medium #5)
          const res = await apiFetch(`/api/lookup/${encodeURIComponent(senderId)}`);
          if (!res.account?.signPub) {
            throw new Error("unknown_citizen");
          }
          if (!isGroupPacket && !res.account.isBot && countOtherCitizens() >= MAX_OTHER_CITIZEN_CONTACTS) {
            throw new Error("other_citizen_cap_exceeded");
          }
          fetchedCitizenAccount = res.account;
          return res.account.signPub;
        }

        if (senderType === "guest") {
          // openEnvelope already verified senderId === deriveGuestIdFromSignPub(candidate.fromSignPub)
          const existing = state.contacts[senderId];
          if (existing && existing.signPub) {
            if (existing.signPub !== candidate.fromSignPub || (existing.encPub && existing.encPub !== candidate.fromEncPub)) {
              keyMismatchUin = senderId;
              throw new Error("guest_key_mismatch");
            }
            return existing.signPub; // TOFU — never overwrite!
          }
          const archivedExisting = (state.archivedGuests || []).find((a) => a?.contact?.uin === senderId);
          if (archivedExisting?.contact?.signPub) {
            if (archivedExisting.contact.signPub !== candidate.fromSignPub) {
              keyMismatchUin = senderId;
              throw new Error("guest_key_mismatch");
            }
            return archivedExisting.contact.signPub;
          }
          // Verify guest signature first; burst guard & unread-safe archiving run after verification
          shouldRegisterGuest = true;
          return candidate.fromSignPub;
        }

        throw new Error("unsupported_sender_type");
      }
    });
  } catch (err) {
    if (err?.transient) {
      return "transient_error";
    }
    if (keyMismatchUin) {
      showToast(`偵測到來自 ${getUinLabel(keyMismatchUin)} 的金鑰不符，已拒收封包`, { variant: "error" });
    }
    return "permanent_reject";
  }

  const from = String(inner.from || "");
  if (!from) return "permanent_reject";
  if (state.blockedUins?.[from]) return "permanent_reject";
  if (via === "p2p" && expectedP2pPeerUin && from !== expectedP2pPeerUin) return "permanent_reject";

  // Replay deduplication LRU for non-streaming packets (Fix #2)
  const packetKey = `${from}:${inner.id}`;
  if (from === String(state.identity.id)) {
    if (seenPacketKeys.has(packetKey)) return "duplicate";
    recordSeenPacket(packetKey);
    const outcome = await handleSelfSync(inner);
    if (outcome === "transient_error") seenPacketKeys.delete(packetKey);
    return outcome;
  }
  if (GROUP_KINDS.has(inner.kind)) {
    // 群友不等於好友：群組封包自成一路，不會把對方加進通訊錄
    if (via !== "relay") return "permanent_reject";
    if (seenPacketKeys.has(packetKey)) return "duplicate";
    recordSeenPacket(packetKey);
    const outcome = await handleGroupPacket(inner, rotatedCitizenAccount || fetchedCitizenAccount);
    if (outcome === "transient_error") seenPacketKeys.delete(packetKey);
    return outcome;
  }
  if (NON_STREAMING_KINDS.has(inner.kind)) {
    if (seenPacketKeys.has(packetKey) || (state.chats[from] || []).some((m) => m.id === inner.id)) {
      return "duplicate";
    }
    recordSeenPacket(packetKey);
  }

  const body = inner.body || {};

  // Commit newly verified contact or verified key rotation ONLY AFTER full Ed25519 + recipient binding + timestamp checks passed
  let wasNewlyAddedContact = false;
  let contactMutated = false;
  if (inner.senderType === "citizen") {
    if (rotatedCitizenAccount && state.contacts[from]) {
      state.contacts[from].signPub = rotatedCitizenAccount.signPub;
      state.contacts[from].encPub = rotatedCitizenAccount.encPub;
      closePeerP2P(from);
      contactMutated = true;
    }
    if (fetchedCitizenAccount && !state.contacts[from]) {
      // Strangers NEVER auto-enter Close Friends ("close") — always "bot" (if bot) or "other" (Fix #3)
      const defaultTier = fetchedCitizenAccount.isBot ? "bot" : "other";
      await upsertContactFromAccount(fetchedCitizenAccount, defaultTier);
      wasNewlyAddedContact = true;
      contactMutated = true;
      const cleanNick = sanitizeNick(inner.fromNick);
      if (cleanNick && cleanNick !== `#${from}`) {
        state.contacts[from].nick = cleanNick;
      }
      sendWatchList();
    } else if (state.contacts[from]) {
      const cleanNick = sanitizeNick(inner.fromNick);
      if (cleanNick && cleanNick !== `#${from}`) {
        state.contacts[from].nick = cleanNick;
      }
    }

    // If peer encrypted using one of our retired X25519 keys, silently notify them so they refresh our new key! (R3 Medium #4)
    if (
      inner.usedRetiredEncPub &&
      !state.identity?.isGuest &&
      (state.presence.status !== "invisible" || state.contacts[from]?.tier === "close")
    ) {
      const lastSent = keyRotatedReplyCooldown.get(from) || 0;
      if (Date.now() - lastSent > 60000) {
        keyRotatedReplyCooldown.set(from, Date.now());
        sendSealedPacket(from, {
          kind: "key-rotated",
          body: { ts: Date.now() },
          ephemeral: false,
          forceRelay: true
        }).catch(() => {});
      }
    }
  } else if (inner.senderType === "guest") {
    // Check if this guest already lives in the recoverable archivedGuests drawer
    const existingArchived = !state.contacts[from]
      ? (state.archivedGuests || []).find((a) => a?.contact?.uin === from)
      : null;

    if (existingArchived) {
      const incomingMsg =
        inner.kind === "note" || inner.kind === "knock"
          ? { id: inner.id, dir: "in", kind: inner.kind, text: String(body.text || ""), ts: inner.ts, via, locked: true }
          : inner.kind === "file"
            ? { id: inner.id, dir: "in", kind: "note", text: `[附件檔案：${String(body.name || "檔案").slice(0, 60)}]`, ts: inner.ts, via, locked: true }
            : null;
      if (incomingMsg) {
        existingArchived.messages = sanitizeArchivedGuestMessages([...(existingArchived.messages || []), incomingMsg]);
        existingArchived.archivedAt = Date.now();
        const cleanNick = sanitizeNick(inner.fromNick);
        if (cleanNick && cleanNick !== from) existingArchived.contact.nick = cleanNick;
        upsertArchivedGuest(existingArchived);
        const saved = await persistState();
        renderRoster();
        return saved ? "ok" : "transient_error";
      }
      return "ok";
    }

    if (shouldRegisterGuest && !state.contacts[from]) {
      // Client-side burst flood protection: max 15 brand-new guests per 60s (R3 Medium #6)
      if (!checkAndRecordNewGuestBurst()) {
        return "permanent_reject";
      }

      const newGuestContact = {
        uin: from,
        nick: sanitizeNick(inner.fromNick) || from,
        signPub: inner.fromSignPub,
        encPub: inner.fromEncPub,
        isBot: false,
        isGuest: true,
        tier: "other",
        publicProfile: null,
        addedAt: Date.now(),
        unread: 0
      };

      const hasRosterSlot = archiveOverflowGuestIfFull();
      if (!hasRosterSlot) {
        // ALL 60 guests on roster are UNREAD — route 61st guest directly into recoverable archivedGuests drawer!
        const firstMsg =
          inner.kind === "note" || inner.kind === "knock"
            ? [{ id: inner.id, dir: "in", kind: inner.kind, text: String(body.text || ""), ts: inner.ts, via, locked: true }]
            : inner.kind === "file"
              ? [{ id: inner.id, dir: "in", kind: "note", text: `[附件檔案：${String(body.name || "檔案").slice(0, 60)}]`, ts: inner.ts, via, locked: true }]
              : [];
        upsertArchivedGuest(buildArchivedGuestEntry(newGuestContact, firstMsg));
        const now = Date.now();
        if (now - lastGuestEvictToastAt >= 60000) {
          lastGuestEvictToastAt = now;
          showToast("60 位臨時訪客皆尚未閱讀，新訪客留言已安全存入「已收納訪客匣」");
        }
        const saved = await persistState();
        renderRoster();
        return saved ? "ok" : "transient_error";
      }

      removedInThisTab.delete(from);
      state.contacts[from] = newGuestContact;
      wasNewlyAddedContact = true;
      contactMutated = true;
    } else if (state.contacts[from]) {
      const cleanNick = sanitizeNick(inner.fromNick);
      if (cleanNick && cleanNick !== from) {
        state.contacts[from].nick = cleanNick;
      }
    }
    presenceMap.set(from, { status: "online", statusText: "臨時訪客在線", vipDirect: false });
  }

  const isViewingPeer = activePeerUin === from && currentNav === "chat";
  let needsPersist = contactMutated;

  switch (inner.kind) {
    case "key-rotated": {
      // Silent cryptographic key refresh packet — no chat bubble, no sound, persist updated contact pubkeys
      renderRoster();
      if (activePeerUin === from) renderChatHeader();
      break;
    }

    case "note": {
      if (EMBED_UIN) clearEmbedReplyTimer();
      const accepted = appendOrUpdateMessage(from, {
        id: inner.id,
        dir: "in",
        kind: "note",
        text: String(body.text || ""),
        actions: state.contacts[from]?.isBot && Array.isArray(body.actions) ? body.actions : [],
        ts: inner.ts,
        via,
        ...readIncomingBurn(body)
      });
      if (!accepted) break;
      if (!isViewingPeer) {
        incrementUnread(from);
      }
      notifyBackgroundSignal(
        `TCQ 加密紙條 · ${getDisplayNick(state.contacts[from])}`,
        "收到一則新的端對端加密紙條，點開即可檢視。",
        from
      );
      clearPeerTyping(from);
      needsPersist = true;
      renderRoster();
      break;
    }

    case "burn": {
      // 對方打開了我傳的閱後即焚；只能刪我自己傳出去的那一則
      const msg = (state.chats[from] || []).find((m) => m.id === body.id && m.dir === "out");
      if (!isLiveBurn(msg)) break;
      burnMessage(from, msg, true);
      needsPersist = true;
      break;
    }

    case "knock": {
      const accepted = appendOrUpdateMessage(from, {
        id: inner.id,
        dir: "in",
        kind: "knock",
        text: String(body.text || "敲了敲門"),
        ts: inner.ts,
        via
      });
      if (!accepted) break;
      playKnockChime();
      clearPeerTyping(from);
      notifyBackgroundSignal(
        `🔔 ${getDisplayNick(state.contacts[from])} 敲了你的門`,
        "收到有聲敲門訊號，點此開啟對話視窗。",
        from
      );

      if (isViewingPeer) {
        triggerKnockHeaderPulse();
      } else {
        incrementUnread(from);
        const peerName = getDisplayNick(state.contacts[from]);
        showToast(`${peerName}（${getUinLabel(from)}）敲了你的門：${String(body.text || "").slice(0, 36)}`, {
          variant: "accent",
          actionLabel: "開啟對話",
          onAction: () => selectPeerChat(from)
        });
      }
      needsPersist = true;
      renderRoster();
      break;
    }

    case "typing": {
      // 還在輸入代表對方活著，逾時重新起算；真正收到回覆才停
      if (EMBED_UIN && embedReplyTimer) armEmbedReplyTimer(embedPendingText);
      const active = Boolean(body.active && body.preview);
      const existing = peerTypingMap.get(from);
      if (existing?.timer) clearTimeout(existing.timer);
      if (!active) {
        peerTypingMap.delete(from);
      } else {
        const timer = setTimeout(() => {
          peerTypingMap.delete(from);
          if (activePeerUin === from) renderPeerLiveTyping();
        }, 8000);
        peerTypingMap.set(from, { preview: String(body.preview).slice(0, 240), active: true, timer });
      }
      if (activePeerUin === from) {
        renderPeerLiveTyping();
      }
      break;
    }

    case "stream-chunk": {
      const msgId = String(body.msgId || inner.id);
      const list = state.chats[from] || [];
      const prev = list.find((m) => m.id === msgId);
      if (prev && (prev.dir !== "in" || prev.locked || prev.streaming !== true)) {
        break;
      }
      const nextText = typeof body.fullText === "string"
        ? body.fullText
        : `${prev?.text || ""}${body.delta || ""}`;

      appendOrUpdateMessage(from, {
        id: msgId,
        dir: "in",
        kind: "note",
        text: nextText,
        streaming: true,
        ts: prev?.ts || inner.ts,
        via
      });
      break;
    }

    case "stream-done": {
      const msgId = String(body.msgId || inner.id);
      const accepted = appendOrUpdateMessage(from, {
        id: msgId,
        dir: "in",
        kind: "note",
        text: String(body.text || ""),
        actions: state.contacts[from]?.isBot && Array.isArray(body.actions) ? body.actions : [],
        streaming: false,
        ts: inner.ts,
        via
      });
      if (!accepted) break;
      if (!isViewingPeer) {
        incrementUnread(from);
      }
      needsPersist = true;
      renderRoster();
      break;
    }

    case "invite-gift": {
      const accepted = appendOrUpdateMessage(from, {
        id: inner.id,
        dir: "in",
        kind: "invite-gift",
        inviteCode: String(body.inviteCode || ""),
        note: String(body.note || "送你一張正式公民門牌邀請碼。"),
        ts: inner.ts,
        via
      });
      if (!accepted) break;
      playOnlineChime();
      if (!isViewingPeer) {
        incrementUnread(from);
        showToast(`收到來自 ${getDisplayNick(state.contacts[from])}（${getUinLabel(from)}）的正式公民邀請碼`, {
          variant: "accent",
          actionLabel: "查看",
          onAction: () => selectPeerChat(from)
        });
      }
      needsPersist = true;
      renderRoster();
      break;
    }

    case "presence-direct": {
      if (
        body.vipPass &&
        typeof body.vipPass.sig === "string" &&
        Number(body.vipPass.exp) > Date.now()
      ) {
        peerVipPasses.set(from, {
          exp: Number(body.vipPass.exp),
          sig: body.vipPass.sig
        });
      }
      const prevOnline = isPeerOnline(from);
      presenceMap.set(from, {
        status: "vip-online",
        statusText: String(body.statusText || "只對摯友亮燈"),
        vipDirect: true
      });
      if (!prevOnline) {
        playOnlineChime();
      }
      renderRoster();
      if (activePeerUin === from) renderChatHeader();
      break;
    }

    case "contact-hello": {
      const senderNick = sanitizeNick(body.nick || inner.fromNick || "");
      if (senderNick && senderNick !== `#${from}` && state.contacts[from]) {
        state.contacts[from].nick = senderNick;
      }
      const peerLabel = getDisplayNick(state.contacts[from]);

      if (wasNewlyAddedContact || !(state.chats[from] || []).some((m) => m.id === inner.id)) {
        appendOrUpdateMessage(from, {
          id: inner.id,
          dir: "in",
          kind: "note",
          text: `${peerLabel}（${getUinLabel(from)}）已傳送聯絡人名片（已先置於「臨時 / 待確認」分層）。`,
          ts: inner.ts,
          via
        });
        if (!isViewingPeer) {
          incrementUnread(from);
          playOnlineChime();
          showToast(`${peerLabel}（${getUinLabel(from)}）已將你加入聯絡人`, {
            variant: "accent",
            actionLabel: "開啟對話",
            onAction: () => selectPeerChat(from)
          });
        }
      }

      needsPersist = true;
      renderRoster();
      if (activePeerUin === from) renderChatHeader();

      // ONLY auto-reply contact-ack to already trusted close/work contacts when NOT invisible (Fix #3)
      const peerTier = state.contacts[from]?.tier || "other";
      if (
        !state.identity?.isGuest &&
        state.presence.status !== "invisible" &&
        (peerTier === "close" || peerTier === "work")
      ) {
        sendSealedPacket(from, {
          kind: "contact-ack",
          body: {
            nick: sanitizeNick(state.profile.nick) || `公民 ${state.identity.id}`,
            statusText: state.presence.statusText || ""
          },
          ephemeral: false
        }).catch(() => {});
      }
      break;
    }

    case "workspace-state": {
      // Fix Audit #2: 嚴格信任閘門——未經使用者主動加入或點選信任前，一律拒收任何聯絡人送來的 workspace-state，防止路人偽造對話紀錄或擠掉真訊息！
      const peerContact = state.contacts[from];
      if (!peerContact || peerContact.isGuest) break;
      if (!peerContact.trustedWorkspace) {
        if (peerContact.tier === "work" || peerContact.tier === "bot") {
          pendingWorkspaceOffers.set(from, {
            workspaceName: String(body.workspaceName || getDisplayNick(peerContact)).slice(0, 32)
          });
          if (activePeerUin === from && currentNav === "chat") {
            renderWorkspaceChannelBar();
          }
        }
        break;
      }

      if (!state.workspaces) state.workspaces = {};
      const prevCh = state.workspaces[from]?.activeChannel;
      const activeChannel = String(body.activeChannel || prevCh || "general");
      state.workspaces[from] = {
        workspaceName: String(body.workspaceName || getDisplayNick(peerContact)).slice(0, 32),
        role: String(body.role || "member"),
        activeChannel,
        channels: Array.isArray(body.channels) ? body.channels.slice(0, 40) : [],
        members: Array.isArray(body.members) ? body.members.slice(0, 200) : []
      };

      if (Array.isArray(body.history)) {
        if (!state.chats[from]) state.chats[from] = [];
        const existingIds = new Set(state.chats[from].map((m) => m.id));
        let addedAny = false;
        for (const h of body.history.slice(-80)) {
          const histId = `ws:${from}:${String(h?.id || "")}`;
          if (!h?.id || existingIds.has(histId)) continue;
          const wsFile = h.kind === "file" ? sanitizeIncomingWorkspaceFile(h.file) : null;
          if (h.kind === "file" && !wsFile) continue;
          const isSelf = String(h.senderUin) === String(state.identity?.id);
          // Skip duplicating self messages already present locally
          if (
            isSelf &&
            state.chats[from].some(
              (m) =>
                m.dir === "out" &&
                m.wsChannel === h.channel &&
                (wsFile
                  ? m.kind === "file" &&
                    m.file?.name === wsFile.name &&
                    Number(m.file?.size || 0) === Number(wsFile.size || 0)
                  : m.text === h.text)
            )
          ) {
            continue;
          }
          // Fix Audit #2: 工作區回補之歷史由工作區節點簽章，絕不可設為 dir:"out" 偽裝成本人送出氣泡！
          state.chats[from].push({
            id: histId,
            dir: "in",
            kind: wsFile ? "file" : h.kind === "knock" ? "knock" : "note",
            text: String(h.text || ""),
            ...(wsFile ? { file: wsFile } : {}),
            wsChannel: String(h.channel || activeChannel),
            wsSenderUin: String(h.senderUin || ""),
            wsSenderNick: isSelf ? `${h.senderNick || "本人"} [歷史同步]` : String(h.senderNick || ""),
            pinned: Boolean(h.pinned),
            ts: Number(h.ts || inner.ts),
            via,
            locked: true
          });
          existingIds.add(histId);
          addedAny = true;
        }
        if (addedAny) {
          // 僅針對工作區頻道訊息獨立控制容量上限（240 則），絕不擠掉使用者與該門牌原本的一對一直接私訊！
          const directMsgs = state.chats[from].filter((m) => !m.wsChannel);
          const wsMsgs = state.chats[from]
            .filter((m) => Boolean(m.wsChannel))
            .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0))
            .slice(-240);
          state.chats[from] = [...directMsgs, ...wsMsgs].sort(
            (a, b) => Number(a.ts || 0) - Number(b.ts || 0)
          );
        }
      }

      if (activePeerUin === from && currentNav === "chat") {
        renderWorkspaceChannelBar();
        renderChatTimeline();
      }
      needsPersist = true;
      break;
    }

    case "workspace-msg": {
      // Fix Audit #2 + Re-audit #1 & #2:
      // 1. 未經使用者主動啟用信任之聯絡人，一律丟棄 workspace-msg；
      // 2. 與 workspace-state 統一使用 `ws:${from}:${msgId}` 編號，徹底消除切換頻道回補歷史時的訊息重複；
      // 3. 本人發言若本機已有相同 dir:"out" 紀錄則略過，但若為 `/pin` 置頂公告或同門牌第二台裝置同步，則以左側 `dir:"in"` 工作區轉發格式呈現（絕不偽造右側本人泡泡，同時讓自己置頂的公告立即顯示）。
      const peerContact = state.contacts[from];
      if (!peerContact || peerContact.isGuest || !peerContact.trustedWorkspace) {
        break;
      }
      const ch = String(body.channel || "general");
      const senderUin = String(body.senderUin || "");
      const msgText = String(body.text || "");
      const msgTs = Number(body.ts || inner.ts);
      const isHistorySync = Boolean(body.isHistorySync);
      const wsFile = body.kind === "file" ? sanitizeIncomingWorkspaceFile(body.file) : null;
      if (body.kind === "file" && !wsFile) {
        break;
      }
      const isSelf = senderUin === String(state.identity?.id);
      if (isSelf) {
        const localOutMsg = (state.chats[from] || []).find(
          (m) =>
            m.dir === "out" &&
            m.wsChannel === ch &&
            (wsFile
              ? m.kind === "file" &&
                m.file?.name === wsFile.name &&
                Number(m.file?.size || 0) === Number(wsFile.size || 0)
              : m.text === msgText) &&
            (isHistorySync || Math.abs(Number(m.ts || 0) - msgTs) < 120000)
        );
        if (localOutMsg) {
          if (body.id && localOutMsg.wsHubId !== String(body.id)) {
            localOutMsg.wsHubId = String(body.id);
            needsPersist = true;
          }
          break;
        }
      }

      const canonicalWsId = `ws:${from}:${String(body.id || inner.id)}`;
      const accepted = appendOrUpdateMessage(from, {
        id: canonicalWsId,
        dir: "in",
        kind: wsFile ? "file" : body.kind === "knock" ? "knock" : "note",
        text: msgText,
        ...(wsFile ? { file: wsFile } : {}),
        wsChannel: ch,
        wsSenderUin: senderUin,
        wsSenderNick: isSelf
          ? `${body.senderNick || "本人"} [${isHistorySync ? "歷史同步" : "工作區同步"}]`
          : String(body.senderNick || ""),
        pinned: Boolean(body.pinned),
        ts: msgTs,
        via
      });
      if (!accepted) break;

      if (isHistorySync && Array.isArray(state.chats[from])) {
        const directMsgs = state.chats[from].filter((m) => !m.wsChannel);
        const wsMsgs = state.chats[from]
          .filter((m) => Boolean(m.wsChannel))
          .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0))
          .slice(-240);
        state.chats[from] = [...directMsgs, ...wsMsgs].sort(
          (a, b) => Number(a.ts || 0) - Number(b.ts || 0)
        );
      }

      if (!isSelf && !isHistorySync) {
        if (body.kind === "knock") {
          playKnockChime();
        }
        if (!isViewingPeer) {
          incrementUnread(from);
        }
        notifyBackgroundSignal(
          `${state.workspaces?.[from]?.workspaceName || getDisplayNick(peerContact)} · #${ch}`,
          wsFile
            ? `${body.senderNick || "成員"} 分享了附件：${wsFile.name}`
            : `${body.senderNick || "成員"} 發佈了新訊息`,
          from
        );
      }
      if (activePeerUin === from && currentNav === "chat") {
        renderChatTimeline();
      }
      needsPersist = true;
      renderRoster();
      break;
    }

    case "contact-ack": {
      const senderNick = sanitizeNick(body.nick || inner.fromNick || "");
      if (senderNick && senderNick !== `#${from}` && state.contacts[from]) {
        state.contacts[from].nick = senderNick;
        needsPersist = true;
        renderRoster();
        if (activePeerUin === from) {
          renderChatHeader();
          renderChatTimeline();
        }
      }
      break;
    }

    case "file": {
      const file = cleanIncomingFile(body);
      if (!file) return "permanent_reject";
      const accepted = appendOrUpdateMessage(from, {
        id: inner.id,
        dir: "in",
        kind: "file",
        file,
        ts: inner.ts,
        via
      });
      if (!accepted) break;
      if (!isViewingPeer) {
        incrementUnread(from);
      }
      needsPersist = true;
      renderRoster();
      break;
    }

    case "webrtc-offer": {
      await handleWebRtcOffer(from, body.sdp);
      break;
    }

    case "webrtc-answer": {
      await handleWebRtcAnswer(from, body.sdp);
      break;
    }

    case "webrtc-ice": {
      await handleWebRtcIce(from, body.candidate);
      break;
    }

    default:
      break;
  }

  if (
    !state.identity?.isGuest &&
    state.presence.status === "invisible" &&
    state.contacts[from]?.tier === "close" &&
    (inner.kind === "note" || inner.kind === "knock")
  ) {
    const lastSent = vipRefreshCooldown.get(from) || 0;
    if (Date.now() - lastSent > 60 * 1000) {
      vipRefreshCooldown.set(from, Date.now());
      broadcastVipPresenceToCloseFriends(from);
    }
  }

  if (ownDeviceCount > 1 && ["note", "knock", "file", "stream-done", "invite-gift"].includes(inner.kind)) {
    const reading = isViewingPeer && document.visibilityState === "visible" && document.hasFocus();
    // P2P 直連或以舊公鑰加密的訊息只有這台收得到，由這台轉給其他裝置
    if (via === "p2p" || inner.usedRetiredEncPub) {
      shareMessageWithOwnDevices(from, String(body.msgId || inner.id), { read: reading });
    }
    if (reading) scheduleReadSync(from);
  }

  if (needsPersist) {
    const saved = await persistState();
    if (!saved) return "transient_error";
  }
  return "ok";
}

function clearPeerTyping(peerUin) {
  const entry = peerTypingMap.get(peerUin);
  if (entry?.timer) clearTimeout(entry.timer);
  peerTypingMap.delete(peerUin);
  if (activePeerUin === peerUin) {
    renderPeerLiveTyping();
  }
}

/* ==========================================================================
   WebRTC P2P DataChannel ("tcq-p2p") Manager
   ========================================================================== */

function ensurePeerConnection(peerUin) {
  let entry = p2pPeers.get(peerUin);
  if (entry?.pc && entry.pc.connectionState !== "failed" && entry.pc.connectionState !== "closed") {
    return entry;
  }

  if (entry?.pc) {
    try {
      entry.pc.close();
    } catch {
      // Ignore
    }
  }

  const pc = new RTCPeerConnection(STUN_CONFIG);
  entry = { pc, dc: null, iceQueue: [] };
  p2pPeers.set(peerUin, entry);

  pc.onicecandidate = (ev) => {
    if (ev.candidate && isTrustedForP2P(peerUin)) {
      sendSealedPacket(peerUin, {
        kind: "webrtc-ice",
        body: { candidate: ev.candidate.toJSON() },
        ephemeral: true,
        forceRelay: true
      }).catch(() => {});
    }
  };

  pc.ondatachannel = (ev) => {
    if (ev.channel.label === "tcq-p2p") {
      attachDataChannel(peerUin, entry, ev.channel);
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "disconnected" || pc.connectionState === "closed") {
      if (entry.dc?.readyState !== "open") {
        renderRoster();
        if (activePeerUin === peerUin) renderChatHeader();
      }
    }
  };

  return entry;
}

async function waitForDataChannelDrain(dc) {
  if (dc.bufferedAmount <= P2P_MAX_BUFFERED) return;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      dc.removeEventListener("bufferedamountlow", onLow);
      clearTimeout(timer);
      resolve();
    };
    const onLow = () => done();
    dc.addEventListener("bufferedamountlow", onLow);
    const timer = setTimeout(done, 45);
  });
}

async function sendP2PSealedOverDataChannel(dc, seal) {
  if (!dc || dc.readyState !== "open") {
    throw new Error("P2P DataChannel 未開啟");
  }
  const singleFrame = JSON.stringify({ type: "p2p-sealed", seal });
  if (singleFrame.length <= P2P_CHUNK_CHARS) {
    dc.send(singleFrame);
    return;
  }

  const sealJson = JSON.stringify(seal);
  const total = Math.ceil(sealJson.length / P2P_CHUNK_CHARS);
  const xferId = randomId(8);
  for (let idx = 0; idx < total; idx++) {
    if (dc.readyState !== "open") {
      throw new Error("P2P 直連於傳檔途中中斷");
    }
    while (dc.bufferedAmount > P2P_MAX_BUFFERED && dc.readyState === "open") {
      await waitForDataChannelDrain(dc);
    }
    const chunk = sealJson.slice(idx * P2P_CHUNK_CHARS, (idx + 1) * P2P_CHUNK_CHARS);
    dc.send(JSON.stringify({ type: "p2p-chunk", xferId, idx, total, chunk }));
  }
}

function attachDataChannel(peerUin, entry, dc) {
  entry.dc = dc;
  entry.rxTransfers = new Map();
  try {
    dc.bufferedAmountLowThreshold = 128 * 1024;
  } catch {
    // Ignore on browsers that do not support bufferedAmountLowThreshold
  }
  dc.onopen = () => {
    renderRoster();
    if (activePeerUin === peerUin) renderChatHeader();
  };
  dc.onclose = () => {
    entry.rxTransfers?.clear();
    renderRoster();
    if (activePeerUin === peerUin) renderChatHeader();
  };
  dc.onerror = () => {
    renderRoster();
    if (activePeerUin === peerUin) renderChatHeader();
  };
  dc.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg?.type === "p2p-sealed" && msg.seal) {
        handleIncomingSeal(msg.seal, "p2p", peerUin);
        return;
      }
      if (msg?.type === "p2p-chunk") {
        const xferId = String(msg.xferId || "");
        const total = Number(msg.total || 0);
        const idx = Number(msg.idx ?? -1);
        const chunk = msg.chunk;
        const maxChunks = Math.ceil((P2P_FILE_LIMIT * 2) / P2P_CHUNK_CHARS) + 12;
        if (
          !xferId ||
          !Number.isInteger(total) ||
          total < 1 ||
          total > maxChunks ||
          !Number.isInteger(idx) ||
          idx < 0 ||
          idx >= total ||
          typeof chunk !== "string" ||
          chunk.length > P2P_CHUNK_CHARS + 1024
        ) {
          return;
        }

        const now = Date.now();
        for (const [k, v] of entry.rxTransfers.entries()) {
          if (now - v.startedAt > 90000) entry.rxTransfers.delete(k);
        }

        let xfer = entry.rxTransfers.get(xferId);
        if (!xfer) {
          if (entry.rxTransfers.size >= 3) {
            const oldestKey = entry.rxTransfers.keys().next().value;
            entry.rxTransfers.delete(oldestKey);
          }
          xfer = {
            total,
            received: 0,
            charCount: 0,
            parts: new Array(total),
            startedAt: now
          };
          entry.rxTransfers.set(xferId, xfer);
        }

        if (xfer.total !== total) {
          entry.rxTransfers.delete(xferId);
          return;
        }

        if (xfer.parts[idx] === undefined) {
          xfer.parts[idx] = chunk;
          xfer.received += 1;
          xfer.charCount += chunk.length;
        }

        if (xfer.charCount > Math.ceil(P2P_FILE_LIMIT * 2)) {
          entry.rxTransfers.delete(xferId);
          return;
        }

        if (xfer.received === xfer.total) {
          entry.rxTransfers.delete(xferId);
          const fullSeal = JSON.parse(xfer.parts.join(""));
          if (fullSeal && typeof fullSeal === "object") {
            handleIncomingSeal(fullSeal, "p2p", peerUin);
          }
        }
      }
    } catch {
      // Ignore malformed frames
    }
  };
}

async function maybeInitiateP2P(peerUin) {
  if (typeof RTCPeerConnection === "undefined") return;
  if (!isTrustedForP2P(peerUin)) return;

  const existing = p2pPeers.get(peerUin);
  if (existing?.dc?.readyState === "open" || existing?.pc?.signalingState === "have-local-offer") {
    return;
  }

  try {
    const entry = ensurePeerConnection(peerUin);
    const dc = entry.pc.createDataChannel("tcq-p2p", { ordered: true });
    attachDataChannel(peerUin, entry, dc);

    const offer = await entry.pc.createOffer();
    await entry.pc.setLocalDescription(offer);

    await sendSealedPacket(peerUin, {
      kind: "webrtc-offer",
      body: { sdp: entry.pc.localDescription.toJSON() },
      ephemeral: true,
      forceRelay: true
    });
  } catch {
    // Seamless fallback to sealed relay
  }
}

async function handleWebRtcOffer(peerUin, sdp) {
  if (typeof RTCPeerConnection === "undefined" || !sdp) return;
  if (!isTrustedForP2P(peerUin)) return;
  try {
    const entry = ensurePeerConnection(peerUin);
    await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));

    for (const cand of entry.iceQueue) {
      await entry.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
    }
    entry.iceQueue = [];

    const answer = await entry.pc.createAnswer();
    await entry.pc.setLocalDescription(answer);

    await sendSealedPacket(peerUin, {
      kind: "webrtc-answer",
      body: { sdp: entry.pc.localDescription.toJSON() },
      ephemeral: true,
      forceRelay: true
    });
  } catch {
    // Fallback to sealed relay
  }
}

async function handleWebRtcAnswer(peerUin, sdp) {
  if (!isTrustedForP2P(peerUin)) return;
  const entry = p2pPeers.get(peerUin);
  if (!entry?.pc || !sdp) return;
  try {
    await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
    for (const cand of entry.iceQueue) {
      await entry.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
    }
    entry.iceQueue = [];
  } catch {
    // Ignore
  }
}

async function handleWebRtcIce(peerUin, candidate) {
  if (!candidate || !isTrustedForP2P(peerUin)) return;
  const entry = p2pPeers.get(peerUin);
  if (!entry?.pc) return;
  if (!entry.pc.remoteDescription) {
    entry.iceQueue.push(candidate);
    return;
  }
  await entry.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
}

function closePeerP2P(peerUin) {
  const entry = p2pPeers.get(peerUin);
  if (!entry) return;
  try {
    entry.dc?.close();
    entry.pc?.close();
  } catch {
    // Ignore
  }
  p2pPeers.delete(peerUin);
}

function closeAllP2P() {
  for (const entry of p2pPeers.values()) {
    try {
      entry.dc?.close();
      entry.pc?.close();
    } catch {
      // Ignore
    }
  }
  p2pPeers.clear();
}

/* ==========================================================================
   Multi-Device Sync（同一門牌的多台裝置互相同步，內容一律封給自己的加密公鑰）
   ========================================================================== */

/** 每個瀏覽器、每個門牌各自一組隨機代號；不寫進 state，避免隨救援包或掃碼搬到另一台 */
function getDeviceId() {
  if (!state.identity || state.identity.isGuest) return "";
  const key = `${LS_DEVICE_ID_PREFIX}${state.identity.id}`;
  try {
    let id = localStorage.getItem(key);
    if (!/^[A-Za-z0-9_-]{16}$/.test(id || "")) {
      id = randomId(12);
      localStorage.setItem(key, id);
    }
    return id;
  } catch {
    return "";
  }
}

async function sendToOwnDevices(body, { ephemeral = false, identity = state.identity } = {}) {
  if (!identity || identity.isGuest || ownDeviceCount < 2) return false;
  if (!ws || ws.readyState !== WebSocket.OPEN || !wsAuthed) return false;
  try {
    const seal = await sealEnvelope({
      senderIdentity: { ...identity, nick: "" },
      recipientId: identity.id,
      recipientEncPubX: identity.encPub,
      packet: { kind: "self-sync", body }
    });
    if (!ws || ws.readyState !== WebSocket.OPEN || !wsAuthed) return false;
    ws.send(JSON.stringify({ type: "relay", to: identity.id, ephemeral, seal }));
    return true;
  } catch {
    return false;
  }
}

function toSyncContact(contact) {
  if (!contact) return null;
  const { uin, nick, signPub, encPub, isBot, isGuest, tier, addedAt, addedByMe } = contact;
  return { uin, nick, signPub, encPub, isBot: Boolean(isBot), isGuest: Boolean(isGuest), tier, addedAt, ...(addedByMe ? { addedByMe: true } : {}) };
}

function toSyncMessage(msg) {
  if (msg?.kind === "file" && msg.file?.dataB64 && msg.file.dataB64.length > SYNC_FILE_B64_LIMIT) {
    return { ...msg, file: { ...msg.file, dataB64: "", dataOmittedFromCloud: true } };
  }
  return msg;
}

/** 把本機的一則訊息送給自己的其他裝置（工作區頻道由 hub 自行同步，不重複送） */
function shareMessageWithOwnDevices(peerUin, msgId, { read = false } = {}) {
  if (ownDeviceCount < 2) return;
  const msg = (state.chats[peerUin] || []).find((m) => m.id === msgId);
  if (!msg || msg.wsChannel || msg.streaming) return;
  sendToOwnDevices({
    op: "msg",
    peer: peerUin,
    contact: toSyncContact(state.contacts[peerUin]),
    msg: toSyncMessage(msg),
    read
  });
}

function scheduleReadSync(peerUin) {
  if (ownDeviceCount < 2 || readSyncTimers.has(peerUin)) return;
  readSyncTimers.set(
    peerUin,
    setTimeout(() => {
      readSyncTimers.delete(peerUin);
      sendToOwnDevices({ op: "read", peer: peerUin });
    }, 1200)
  );
}

function getSyncableMessages(peerUin) {
  return (state.chats[peerUin] || []).filter((m) => m?.id && !m.wsChannel && !m.streaming);
}

/** 上線後告訴自己的其他裝置「我有哪些訊息」，由對方補送缺的 */
function requestOwnDeviceCatchUp() {
  if (ownDeviceCount < 2 || Date.now() - lastCatchUpAt < 20000) return;
  lastCatchUpAt = Date.now();
  let since = Date.now() - SYNC_WINDOW_MS;
  let all = [];
  for (const peerUin of Object.keys(state.chats)) {
    for (const m of getSyncableMessages(peerUin)) {
      // 還沒焚掉的不列進「已有」，另一台若已經看過，就會把刪除紀錄補過來
      if (Number(m.ts || 0) >= since && !isLiveBurn(m)) all.push({ peerUin, id: m.id, ts: Number(m.ts) });
    }
  }
  if (all.length > SYNC_MAX_IDS) {
    all = all.sort((a, b) => b.ts - a.ts).slice(0, SYNC_MAX_IDS);
    since = all[all.length - 1].ts;
  }
  const have = {};
  for (const { peerUin, id } of all) (have[peerUin] ||= []).push(id);
  const full = {};
  for (const [peerUin, list] of Object.entries(state.chats)) {
    if (list.length >= 300) full[peerUin] = Number(list[0]?.ts || 0);
  }
  // 群組資料一起帶去：兩邊互相補，不管誰比較舊
  sendToOwnDevices({ op: "sync-req", have, full, since, groups: state.groups, peers: state.groupPeers }, { ephemeral: true });
}

async function answerOwnDeviceCatchUp(body) {
  if (Object.keys(state.groups).length) await sendToOwnDevices({ op: "groups", groups: state.groups, peers: state.groupPeers }, { ephemeral: true });
  const have = body.have && typeof body.have === "object" ? body.have : {};
  const full = body.full && typeof body.full === "object" ? body.full : {};
  const since = Math.max(Number(body.since) || 0, Date.now() - SYNC_WINDOW_MS);

  let missingHere = false;
  const queue = [];
  for (const [peerUin, ids] of Object.entries(have)) {
    if (!Array.isArray(ids) || state.blockedUins?.[peerUin]) continue;
    const mine = new Set((state.chats[peerUin] || []).map((m) => m.id));
    if (ids.some((id) => !mine.has(id))) missingHere = true;
  }
  for (const peerUin of Object.keys(state.chats)) {
    if (state.blockedUins?.[peerUin] || !hasChat(peerUin)) continue;
    const theirs = new Set(Array.isArray(have[peerUin]) ? have[peerUin] : []);
    const floor = Math.max(since, Number(full[peerUin]) || 0);
    for (const m of getSyncableMessages(peerUin)) {
      if (Number(m.ts || 0) >= floor && !theirs.has(m.id)) queue.push({ peerUin, msg: toSyncMessage(m) });
    }
  }
  queue.sort((a, b) => Number(a.msg.ts) - Number(b.msg.ts));

  let batch = {};
  let size = 0;
  const flush = async () => {
    if (!size) return;
    await sendToOwnDevices({ op: "msgs", chats: batch }, { ephemeral: true });
    batch = {};
    size = 0;
    await new Promise((r) => setTimeout(r, 100));
  };
  for (const { peerUin, msg } of queue.slice(-600)) {
    const len = JSON.stringify(msg).length;
    if (size && size + len > 300000) await flush();
    batch[peerUin] ||= {
      contact: toSyncContact(state.contacts[peerUin]),
      unread: Number((state.contacts[peerUin] || state.groups[peerUin])?.unread || 0),
      msgs: []
    };
    batch[peerUin].msgs.push(msg);
    size += len;
  }
  await flush();
  if (missingHere) requestOwnDeviceCatchUp();
}

function applySyncedContact(peerUin, contact) {
  if (state.contacts[peerUin]) return true;
  const kind = classifyPeerId(peerUin);
  if (
    !kind ||
    !contact ||
    String(contact.uin) !== peerUin ||
    !/^[A-Za-z0-9_-]{43}$/.test(String(contact.signPub || "")) ||
    !/^[A-Za-z0-9_-]{43}$/.test(String(contact.encPub || ""))
  ) {
    return false;
  }
  removedInThisTab.delete(peerUin);
  state.contacts[peerUin] = {
    uin: peerUin,
    nick: sanitizeNick(contact.nick),
    signPub: contact.signPub,
    encPub: contact.encPub,
    isBot: Boolean(contact.isBot),
    isGuest: kind === "guest",
    tier: TIER_ORDER.includes(contact.tier) ? contact.tier : "other",
    publicProfile: null,
    addedAt: Number(contact.addedAt) || Date.now(),
    ...(contact.addedByMe ? { addedByMe: true } : {}),
    unread: 0
  };
  return true;
}

function applySyncedMessage(peerUin, msg) {
  if (!msg?.id || typeof msg.id !== "string" || (msg.dir !== "in" && msg.dir !== "out") || msg.wsChannel) return false;
  if (isWipedGroupMessage(peerUin, msg)) return false;
  const list = (state.chats[peerUin] ||= []);
  const existing = list.find((m) => m.id === msg.id);
  if (existing) {
    // 這台可能只收到逐字串流的前半段，用另一台的完整版補齊
    if (existing.streaming && existing.dir === msg.dir) {
      Object.assign(existing, msg, { streaming: false, locked: true });
      return true;
    }
    if (msg.burn?.gone && isLiveBurn(existing)) {
      burnMessage(peerUin, existing, msg.burn.seen);
      return true;
    }
    return false;
  }
  list.push({ ...msg, streaming: false, locked: true });
  list.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  if (list.length > 300) list.splice(0, list.length - 300);
  return true;
}

function dropContactLocally(peerUin) {
  closePeerP2P(peerUin);
  delete state.contacts[peerUin];
  removedInThisTab.add(peerUin);
  unreadMap.delete(peerUin);
  presenceMap.delete(peerUin);
  composerDrafts.delete(peerUin);
  clearPeerTyping(peerUin);
  if (activePeerUin === peerUin) {
    activePeerUin = null;
    mobileStageOpen = false;
    switchNav("chat");
  }
}

async function handleSelfSync(inner) {
  if (inner.kind !== "self-sync" || state.identity?.isGuest) return "permanent_reject";
  const body = inner.body || {};
  const peerUin = String(body.peer || "");
  let changed = false;
  let addedContact = false;

  const applyChat = (uin, contact, msgs) => {
    if (state.blockedUins?.[uin]) return 0;
    if (isGroupId(uin)) return groupOf(uin) ? msgs.filter((m) => applySyncedMessage(uin, m)).length : 0;
    const existed = Boolean(state.contacts[uin]);
    if (!applySyncedContact(uin, contact)) return 0;
    if (!existed) addedContact = true;
    return msgs.filter((m) => applySyncedMessage(uin, m)).length;
  };

  switch (body.op) {
    case "msg": {
      if (applyChat(peerUin, body.contact, [body.msg]) > 0) {
        changed = true;
        const viewing = activePeerUin === peerUin && currentNav === "chat";
        if (body.msg.dir === "in" && !body.read && !viewing) incrementUnread(peerUin);
      }
      break;
    }
    case "msgs": {
      for (const [uin, chat] of Object.entries(body.chats || {})) {
        if (!Array.isArray(chat?.msgs) || applyChat(uin, chat.contact, chat.msgs) === 0) continue;
        changed = true;
        const unread = Math.max(0, Number(chat.unread) || 0);
        if (unread > (unreadMap.get(uin) || 0) && !(activePeerUin === uin && currentNav === "chat")) {
          unreadMap.set(uin, unread);
          setStoredUnread(uin, unread);
        }
      }
      break;
    }
    case "burn": {
      const msg = (state.chats[peerUin] || []).find((m) => m.id === body.id);
      if (!isLiveBurn(msg)) break;
      burnMessage(peerUin, msg, true);
      changed = true;
      break;
    }
    case "read": {
      changed = clearUnread(peerUin);
      break;
    }
    case "groups": {
      changed = await mergeOwnDeviceGroups(body.groups, body.peers);
      if (isGroupId(activePeerUin) && !groupOf(activePeerUin)) {
        activePeerUin = null;
        switchNav("chat");
      }
      break;
    }
    case "block": {
      if (!classifyPeerId(peerUin) || state.blockedUins?.[peerUin]) break;
      (state.blockedUins ||= {})[peerUin] = {
        uin: peerUin,
        nick: sanitizeNick(body.nick) || getUinLabel(peerUin),
        blockedAt: Date.now()
      };
      unblockedInThisTab.delete(peerUin);
      dropContactLocally(peerUin);
      sendWatchList();
      changed = true;
      break;
    }
    case "unblock": {
      if (!state.blockedUins?.[peerUin]) break;
      delete state.blockedUins[peerUin];
      unblockedInThisTab.add(peerUin);
      changed = true;
      break;
    }
    case "sync-req": {
      if (body.groups) changed = await mergeOwnDeviceGroups(body.groups, body.peers);
      const answer = () => answerOwnDeviceCatchUp(body);
      if (navigator.locks?.request) {
        // 同一瀏覽器開多個分頁時只由一個分頁回覆
        navigator.locks.request("tcq-own-device-sync", { ifAvailable: true }, (lock) => (lock ? answer() : null)).catch(() => {});
      } else {
        answer().catch(() => {});
      }
      break;
    }
    case "new-keys": {
      // 另一台裝置正要換鑰（為了加入新裝置）：先存成待對帳，等伺服器確認換鑰後才啟用
      if (state.identity.pendingRotation?.signPub && !state.identity.pendingRotation.fromOtherDevice) break;
      const { signPrivJwk, encPrivJwk } = body;
      if (!signPrivJwk?.x || !encPrivJwk?.x) return "permanent_reject";
      const keys = await importNonExtractableIdentity(signPrivJwk, encPrivJwk);
      state.identity.pendingRotation = {
        signPub: signPrivJwk.x,
        encPub: encPrivJwk.x,
        ...keys,
        ts: Date.now(),
        forDeviceLink: true,
        fromOtherDevice: true
      };
      return (await persistState({ mergeDisk: false })) ? "ok" : "transient_error";
    }
    default:
      break;
  }

  if (!changed) return "ok";
  if (addedContact) sendWatchList();
  renderRoster();
  if (hasChat(activePeerUin) && currentNav === "chat") {
    renderChatHeader();
    renderChatTimeline();
  }
  return (await persistState()) ? "ok" : "transient_error";
}

/* ==========================================================================
   Device Link（掃碼加裝置）
   ========================================================================== */

const LINK_CLOSE_TEXT = {
  not_found: "這個 QR code 已失效。請在原本的裝置重新按一次「加裝置」。",
  in_use: "這個 QR code 已經被另一台裝置用過了。如果不是你，請在原本的裝置關掉畫面，重新產生一個。",
  replaced: "你在另一個視窗產生了新的 QR code，這個已失效。",
  peer_left: "另一台裝置中斷了連線，請重新產生 QR code 再試一次。",
  bad_sig: "這台裝置的金鑰已失效，無法加入新裝置。"
};

function cancelLinkSession() {
  const session = linkSession;
  linkSession = null;
  if (!session) return;
  clearInterval(session.timer);
  try {
    session.sock?.close();
  } catch {
    // Ignore
  }
}

/** 開一條只用來配對的連線；handlers: { auth(nonce), ready(msg), data(frame), closed(text) } */
function openLinkSocket(handlers) {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const sock = new WebSocket(`${proto}//${window.location.host}/ws`);
  let finished = false;
  let chain = Promise.resolve();
  const finish = (text) => {
    if (finished) return;
    finished = true;
    handlers.closed(text);
  };
  sock.onmessage = (event) => {
    // 依序處理，避免分塊解密時亂序
    chain = chain
      .then(async () => {
        const msg = JSON.parse(event.data);
        if (msg.type === "challenge") sock.send(JSON.stringify(await handlers.auth(msg.nonce)));
        else if (msg.type === "link-ready") await handlers.ready(msg);
        else if (msg.type === "link" && msg.data) await handlers.data(msg.data);
        else if (msg.type === "link-closed") finish(LINK_CLOSE_TEXT[msg.reason] || "配對連線已中斷，請重新產生 QR code。");
      })
      .catch((err) => {
        finish(err?.message || "配對失敗，請重新產生 QR code。");
        sock.close();
      });
  };
  sock.onclose = () => {
    chain.then(() => finish("配對連線已中斷，請重新產生 QR code。"));
  };
  return {
    sock,
    send: (data) => sock.send(JSON.stringify({ type: "link", data })),
    done: () => {
      finished = true;
    }
  };
}

function getExportableJwks() {
  const cur = state.identity;
  for (const cand of [ephemeralBackupJwks, cur]) {
    if (cand?.id === cur.id && cand.signPrivJwk?.x === cur.signPub && cand.encPrivJwk?.x === cur.encPub) {
      return { id: cur.id, signPrivJwk: cand.signPrivJwk, encPrivJwk: cand.encPrivJwk };
    }
  }
  return null;
}

/** 私鑰已鎖定、無法匯出時，換一把新的給兩台共用；好友端以簽章證明鏈自動接受 */
async function rotateKeysForDeviceLink() {
  if (state.identity.pendingRotation?.signPub) {
    await reconcilePendingKeyRotation();
    if (state.identity.pendingRotation?.signPub) {
      throw new Error("上一次換鑰還沒完成，請確認網路後再試一次。");
    }
  }
  const bundle = await generateIdentityBundle();
  const keys = await importNonExtractableIdentity(bundle.signPrivJwk, bundle.encPrivJwk);
  const old = state.identity;
  const ts = Date.now();
  const text = `rotate-keys:${old.id}:${bundle.signPub}:${bundle.encPub}:${ts}`;
  const oldSig = await signText(text, getSigningKey(old));
  const newSig = await signText(text, bundle.signPrivJwk);

  old.pendingRotation = { signPub: bundle.signPub, encPub: bundle.encPub, ...keys, ts, forDeviceLink: true };
  if (!(await persistState({ mergeDisk: false }))) {
    delete old.pendingRotation;
    throw new Error("無法把新金鑰存進這個瀏覽器，尚未換鑰。");
  }
  // 其他已登入且在線的裝置先拿到新鑰，換鑰後才不會被登出
  if (await sendToOwnDevices(
    { op: "new-keys", signPrivJwk: bundle.signPrivJwk, encPrivJwk: bundle.encPrivJwk },
    { ephemeral: true }
  )) {
    await new Promise((r) => setTimeout(r, 1200));
  }

  try {
    await apiFetch("/api/rotate-keys", {
      method: "POST",
      body: { uin: old.id, newSignPub: bundle.signPub, newEncPub: bundle.encPub, ts, oldSig, newSig }
    });
  } catch (err) {
    const outcome = await reconcilePendingKeyRotation({ allowClearOnConfirmedOld: !err?.transient });
    if (outcome !== "committed") throw new Error(err?.message || "換鑰沒有完成，請稍後再試。");
  }

  if (state.identity.signPub !== bundle.signPub) {
    state.identity = {
      id: old.id,
      isGuest: false,
      signPub: bundle.signPub,
      encPub: bundle.encPub,
      ...keys,
      prevEncKeys: pruneRetiredEncKeys([
        ...(old.prevEncKeys || []),
        { encPub: old.encPub, encPrivKey: old.encPrivKey || undefined, encPrivJwk: old.encPrivKey ? undefined : old.encPrivJwk, retiredAt: ts }
      ])
    };
    await persistState({ mergeDisk: false });
  }
  markBackupNeeded();
  await persistState({ mergeDisk: false });
  if (gdriveCfg?.hasRemoteIdVault) {
    gdriveCfg.hasRemoteIdVault = false; // 雲端那份是舊鑰，已不能還原
    await saveGdriveSyncConfig();
  }
  ephemeralBackupJwks = { id: old.id, signPrivJwk: bundle.signPrivJwk, encPrivJwk: bundle.encPrivJwk };
  shouldBroadcastKeyRotated = true;
  closeAllP2P();
  disconnectWebSocket();
  connectWebSocket();
  return ephemeralBackupJwks;
}

/** 組出要搬到新裝置的資料；附件從最新的開始放，超過預算的只留檔名 */
function buildDeviceLinkPayload(jwks) {
  const snap = buildCurrentCloudSnapshot();
  const files = Object.values(snap.chats)
    .flat()
    .filter((m) => m?.file?.dataB64)
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  let budget = 20 * 1024 * 1024;
  const omit = new Set();
  for (const m of files) {
    budget -= m.file.dataB64.length;
    if (budget < 0) omit.add(m);
  }
  const chats = {};
  for (const [uin, list] of Object.entries(snap.chats)) {
    chats[uin] = list.map((m) =>
      omit.has(m) ? { ...m, file: { ...m.file, dataB64: "", dataOmittedFromCloud: true } } : m
    );
  }
  return {
    v: 1,
    state: {
      version: 2,
      identity: {
        id: state.identity.id,
        isGuest: false,
        signPub: jwks.signPrivJwk.x,
        encPub: jwks.encPrivJwk.x,
        signPrivJwk: jwks.signPrivJwk,
        encPrivJwk: jwks.encPrivJwk
      },
      profile: state.profile,
      presence: state.presence,
      contacts: state.contacts,
      collapsedTiers: state.collapsedTiers,
      archivedGuests: state.archivedGuests,
      blockedUins: state.blockedUins,
      invites: state.invites,
      inviteClaimEligibleAt: state.inviteClaimEligibleAt,
      workspaces: state.workspaces,
      groups: state.groups,
      groupPeers: state.groupPeers,
      chats
    }
  };
}

async function openAddDeviceDrawer() {
  if (!state.identity || state.identity.isGuest) return;
  const willRotate = !getExportableJwks();
  openDrawer(
    "加到手機或另一台電腦",
    (body) => {
      const sec = document.createElement("section");
      sec.className = "drawer-section";
      sec.innerHTML = `
        <p class="field-hint">要加手機，用手機相機掃這個 QR code；要加電腦，按下面「複製連結」傳到那台打開。號碼、聯絡人和對話會加密傳過去，我們的伺服器看不到內容。</p>
        <div class="devlink-qr" data-role="qr"></div>
        <p class="field-hint devlink-center" data-role="status">正在產生 QR code...</p>
        <form class="gate-form hidden" data-role="code-form" autocomplete="off" novalidate>
          <div class="field">
            <label class="field-label" for="devlink-code">輸入新裝置畫面上的 6 位數字</label>
            <input id="devlink-code" name="code" class="input mono devlink-code-input" inputmode="numeric" maxlength="7" autocomplete="off" placeholder="000000">
          </div>
          <p class="field-hint">只輸入你自己那台裝置上的數字。別人傳給你的數字不要輸入，否則對方就能用你的號碼。</p>
          <button type="submit" class="btn btn-primary">確認並傳送</button>
        </form>
        <div class="inline-feedback hidden" data-role="fb"></div>
        ${
          willRotate
            ? `<p class="field-hint" data-role="rotate-note">這台的私鑰已鎖定，所以會自動換一把新的給兩台用。好友不用重加，但先前的備份檔和 Google Drive 裡的鑰匙備份會失效，完成後接著重新備份一次就好。${
                ownDeviceCount > 1 ? "其他已登入的裝置請先打開 TCQ，否則那台要重新掃碼。" : ""
              }</p>`
            : ""
        }
        <div class="devlink-actions">
          <button type="button" class="btn btn-sm hidden" data-role="copy">複製連結</button>
          <button type="button" class="btn btn-primary hidden" data-role="retry">重新產生 QR code</button>
        </div>
      `;
      body.appendChild(sec);
      startAddDeviceSession(sec, willRotate);
    },
    { keepBackupJwks: true, guardBackup: true }
  );
}

async function startAddDeviceSession(sec, willRotate) {
  const $r = (role) => sec.querySelector(`[data-role="${role}"]`);
  const [qrBox, statusEl, form, fb, copyBtn, retryBtn] = ["qr", "status", "code-form", "fb", "copy", "retry"].map($r);
  const session = { timer: null, sock: null };
  linkSession = session;
  let keys = null;
  let hello = null;
  let triesLeft = 3;
  let resolveAck = null;
  let sending = false;

  const stop = (text) => {
    if (linkSession === session) linkSession = null;
    clearInterval(session.timer);
    session.link?.done();
    session.sock?.close();
    qrBox.classList.add("hidden");
    form.classList.add("hidden");
    statusEl.classList.add("hidden");
    copyBtn.classList.add("hidden");
    retryBtn.classList.remove("hidden");
    showFeedback(fb, text, "error");
    resolveAck?.(false);
  };
  retryBtn.addEventListener("click", () => openAddDeviceDrawer());

  try {
    const host = await generateLinkKeyPair();
    const room = await linkRoomId(host.pub);
    const url = `${window.location.origin}/link#${host.pub}`;
    if (linkSession !== session) return;

    const link = openLinkSocket({
      auth: async (nonce) => ({
        type: "auth",
        mode: "link-host",
        id: state.identity.id,
        room,
        sig: await signText(`ws-auth:link-host:${state.identity.id}:${room}:${nonce}`, getSigningKey(state.identity))
      }),
      ready: () => {
        qrBox.innerHTML = qrSvg(url, "加入新裝置的 QR code");
        copyBtn.classList.remove("hidden");
        const until = Date.now() + LINK_TTL_MS;
        const tick = () => {
          const left = Math.ceil((until - Date.now()) / 1000);
          if (left <= 0) {
            stop("QR code 已過期。");
            return;
          }
          statusEl.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} 後失效`;
        };
        tick();
        session.timer = setInterval(tick, 1000);
      },
      data: async (frame) => {
        if (frame.t === "hello" && !hello) {
          keys = await deriveLinkKeys({ privateKey: host.privateKey, peerPub: frame.pub, hostPub: host.pub, joinPub: frame.pub });
          hello = frame;
          clearInterval(session.timer);
          qrBox.classList.add("hidden");
          copyBtn.classList.add("hidden");
          statusEl.textContent = "新裝置已連上。";
          form.classList.remove("hidden");
          form.elements.code.focus();
        } else if (frame.t === "ack") {
          resolveAck?.(true);
        } else if (frame.t === "done" && keys && sending && (await verifyLinkMac(keys.macKey, "done", frame.mac))) {
          link.done();
          link.sock.close();
          if (linkSession === session) linkSession = null;
          renderAddDeviceSuccess(sec, willRotate);
        }
      },
      closed: (text) => stop(text)
    });
    session.link = link;
    session.sock = link.sock;
    copyBtn.addEventListener("click", () => copyToClipboard(url, "連結已複製，請在自己的另一台裝置打開"));

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const code = form.elements.code.value.replace(/\D/g, "");
      const btn = form.querySelector("button");
      if (code.length !== 6 || sending) {
        if (!sending) showFeedback(fb, "請輸入 6 位數字。", "error");
        return;
      }
      btn.disabled = true;
      if (!(await verifyLinkMac(keys.macKey, `code:${code}`, hello.tag))) {
        triesLeft -= 1;
        btn.disabled = false;
        form.elements.code.select();
        if (triesLeft <= 0) stop("數字錯了 3 次，為了安全已取消，請重新產生 QR code。");
        else showFeedback(fb, `數字不對，還可以試 ${triesLeft} 次。`, "error");
        return;
      }
      sending = true;
      showFeedback(fb, "");
      form.classList.add("hidden");
      try {
        let jwks = getExportableJwks();
        if (!jwks) {
          statusEl.textContent = "正在換新金鑰...";
          deviceLinkRotating = true;
          try {
            jwks = await rotateKeysForDeviceLink();
          } finally {
            deviceLinkRotating = false;
          }
        }
        for await (const chunk of encryptLinkPayload(keys.aesKey, buildDeviceLinkPayload(jwks))) {
          if (linkSession !== session) return;
          statusEl.textContent = `正在傳送，請不要關掉這個畫面（${Math.round((chunk.seq / chunk.total) * 100)}%）`;
          const acked = new Promise((resolve) => {
            resolveAck = resolve;
            setTimeout(() => resolve(false), 30000);
          });
          link.send(chunk);
          if (!(await acked)) throw new Error("新裝置沒有回應，請重新產生 QR code 再試一次。");
        }
        if (linkSession === session) statusEl.textContent = "已傳完，等新裝置登入...";
      } catch (err) {
        if (linkSession === session) stop(err.message || "傳送失敗，請重新產生 QR code。");
      }
    });
  } catch (err) {
    stop(err?.message || "無法產生 QR code，請稍後再試。");
  }
}

function renderAddDeviceSuccess(sec, rotated) {
  const label = escapeHtml(getUinLabel(state.identity.id));
  sec.innerHTML = `
    <div class="inline-feedback success">新裝置已登入 ${label}。之後兩台的對話會自動同步。</div>
    ${rotated ? `<p>還差一步：以前的備份已經不能用了，現在重新備份一次。</p>` : `<button type="button" class="btn btn-primary" data-role="close">完成</button>`}
  `;
  sec.querySelector('[data-role="close"]')?.addEventListener("click", () => closeDrawer());
  if (rotated) buildBackupForm(sec.parentElement);
  showToast("新裝置已加入", { variant: "success" });
}

/** LINE、FB、IG、Threads 等 App 內建的瀏覽器（Threads 的識別字是 Barcelona）：在裡面領號或登入，下次會找不到 */
function isInAppBrowser() {
  return /\bLine\/|FBAN|FBAV|Instagram|Barcelona|MicroMessenger/i.test(navigator.userAgent);
}

/** iPhone／iPad 的 Safari 分頁（不是從主畫面圖示打開的） */
function isIosBrowserTab() {
  return (
    (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)) &&
    !window.matchMedia("(display-mode: standalone)").matches &&
    !navigator.standalone
  );
}

/** 新裝置端：開啟 /link#<公鑰> 或在首頁貼上連結 */
async function openJoinDeviceDrawer(hostPub) {
  const saved = await dbGet(DB_KEY_CITIZEN);
  const current = saved?.identity && !saved.identity.isGuest ? saved.identity.id : null;
  const inApp = isInAppBrowser();
  const isIosTab = isIosBrowserTab();
  const url = `${window.location.origin}/link#${hostPub}`;

  openDrawer("登入這台裝置", (body) => {
    const sec = document.createElement("section");
    sec.className = "drawer-section";
    body.appendChild(sec);

    const showStart = (html, buttonText) => {
      sec.innerHTML = `${html}<div class="devlink-actions">
        <button type="button" class="btn btn-primary" data-role="go">${buttonText}</button>
        <button type="button" class="btn" data-role="copy">複製連結</button></div>`;
      sec.querySelector('[data-role="copy"]').addEventListener("click", () => copyToClipboard(url, "連結已複製"));
      return sec.querySelector('[data-role="go"]');
    };

    if (inApp) {
      showStart(
        `<p>你正在 App 內建的瀏覽器裡，在這裡登入，下次會找不到。請改用 Safari 或 Chrome 開啟。</p>`,
        "用瀏覽器開啟"
      ).addEventListener("click", () => {
        window.location.href = `${window.location.origin}/link?openExternalBrowser=1#${hostPub}`;
      });
      return;
    }
    if (current || isIosTab) {
      const warn = current
        ? `<div class="inline-feedback error">這台目前登入的是 #${escapeHtml(current)}。如果要加入的是同一個號碼，對話會合併；如果是另一個號碼，#${escapeHtml(current)} 會從這台移除，沒有備份檔就救不回來。</div>`
        : "";
      const ios = isIosTab
        ? `<p class="field-hint">想在 iPhone 收到通知的話，請先「複製連結」，把 TCQ 加入主畫面，再從桌面圖示打開並貼上連結。主畫面版和 Safari 的資料是分開的。</p>`
        : "";
      showStart(`${warn}${ios}`, current ? "我知道，繼續" : "在這裡登入").addEventListener("click", () =>
        startJoinSession(sec, hostPub)
      );
      return;
    }
    // 沒號碼的人也要自己按下去才開始：別人傳來的連結，點開不該直接配對
    showStart(
      `<p>要把你另一台裝置上的號碼，登入到這台嗎？</p><p class="field-hint">這個連結應該是你自己從另一台裝置拿來的。如果是別人傳給你的，請直接關掉。</p>`,
      "在這裡登入"
    ).addEventListener("click", () => startJoinSession(sec, hostPub));
  });
}

async function startJoinSession(sec, hostPub) {
  const session = { timer: null, sock: null };
  linkSession = session;
  sec.innerHTML = `
    <p data-role="status">正在連到原本的裝置...</p>
    <div class="devlink-code hidden" data-role="code"></div>
    <div class="inline-feedback hidden" data-role="fb"></div>
  `;
  const statusEl = sec.querySelector('[data-role="status"]');
  const codeEl = sec.querySelector('[data-role="code"]');
  const fail = (text) => {
    if (linkSession === session) linkSession = null;
    codeEl.classList.add("hidden");
    statusEl.classList.add("hidden");
    showFeedback(sec.querySelector('[data-role="fb"]'), text, "error");
  };

  try {
    const mine = await generateLinkKeyPair();
    const keys = await deriveLinkKeys({ privateKey: mine.privateKey, peerPub: hostPub, hostPub, joinPub: mine.pub });
    const room = await linkRoomId(hostPub);
    const code = randomLinkCode();
    const chunks = [];
    if (linkSession !== session) return;

    const link = openLinkSocket({
      auth: async () => ({ type: "auth", mode: "link-join", room }),
      ready: async () => {
        link.send({ t: "hello", pub: mine.pub, tag: await linkMac(keys.macKey, `code:${code}`) });
        statusEl.textContent = "在原本的裝置輸入這組數字：";
        codeEl.textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
        codeEl.classList.remove("hidden");
      },
      data: async (frame) => {
        if (frame.t !== "data") return;
        if (frame.seq !== chunks.length || !(frame.total > 0 && frame.total <= 400)) throw new Error("收到的資料順序不對，請重新掃碼。");
        chunks.push(await decryptLinkChunk(keys.aesKey, frame));
        codeEl.classList.add("hidden");
        statusEl.textContent = `正在接收對話（${Math.round((chunks.length / frame.total) * 100)}%）`;
        link.send({ t: "ack", seq: frame.seq });
        if (chunks.length < frame.total) return;

        const payload = joinLinkChunks(chunks);
        const targetId = String(payload?.state?.identity?.id || "");
        // 寫入前再問一次：對方送來的可能不是自己的號碼（有人拿自己的號碼騙你登入，之後就讀得到你的對話）
        statusEl.textContent = `資料收到了。即將在這台登入 #${targetId}。`;
        const ask = document.createElement("div");
        ask.dataset.role = "join-confirm";
        ask.innerHTML = `<p class="field-hint">#<span data-role="uin"></span> 是你自己的號碼才繼續。不是的話請按取消，這台不會留下任何資料。</p>
          <div class="devlink-actions">
            <button type="button" class="btn btn-primary" data-role="join-yes">是我的號碼，登入</button>
            <button type="button" class="btn" data-role="join-no">不是我的，取消</button>
          </div>`;
        ask.querySelector('[data-role="uin"]').textContent = targetId;
        sec.appendChild(ask);
        const agreed = await new Promise((resolve) => {
          ask.querySelector('[data-role="join-yes"]').addEventListener("click", () => resolve(true));
          ask.querySelector('[data-role="join-no"]').addEventListener("click", () => resolve(false));
        });
        ask.remove();
        if (!agreed) {
          chunks.length = 0;
          link.done();
          link.sock.close();
          fail("已取消，這台沒有登入任何號碼。");
          return;
        }
        statusEl.textContent = "正在登入...";
        const saved = await dbGet(DB_KEY_CITIZEN);
        const local = saved?.identity?.id === targetId ? saved : null;
        linkSession = null; // 登入流程會關閉抽屜，不要連帶切斷配對連線
        await verifyAndCommitRestoredVault(payload.state, { requireConfirmIfExisting: false });
        link.send({ t: "done", mac: await linkMac(keys.macKey, "done") });
        link.done();
        setTimeout(() => link.sock.close(), 1500);
        if (local) {
          await mergeCloudSnapshotIntoCurrentState({ ...local, uin: targetId });
        }
      },
      closed: fail
    });
    session.sock = link.sock;
  } catch (err) {
    fail(err?.message || "無法連線，請重新掃碼。");
  }
}

/* ==========================================================================
   WebSocket Protocol (/ws)
   ========================================================================== */

function connectWebSocket() {
  if (!state.identity) return;
  clearTimeout(wsReconnectTimer);
  wsIntentionalClose = false;

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${window.location.host}/ws`;

  updateWsIndicator(false, false);
  const sockSignPub = state.identity.signPub; // 這條連線是用哪把鑰匙登入的
  const sock = new WebSocket(url);
  ws = sock;

  sock.onopen = () => {
    if (ws !== sock) return;
    wsReconnectAttempt = 0;
    updateWsIndicator(true, false);
  };

  sock.onmessage = async (event) => {
    if (ws !== sock) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case "challenge": {
        try {
          await handleWsChallenge(msg.nonce, sock);
        } catch (err) {
          showToast(`連線簽章失敗：${err?.message || "金鑰異常"}`, { variant: "error" });
        }
        break;
      }

      case "auth-ok":
      case "watch-sync": {
        if (msg.type === "auth-ok") {
          updateWsIndicator(true, true);
          startWsKeepalive();
          reportVisibility();
          ownDeviceCount = Number(msg.devices) || 0;
          requestOwnDeviceCatchUp();
        }

        const watched = msg.watchedPresence || {};
        for (const [uin, info] of Object.entries(watched)) {
          const prev = presenceMap.get(uin);
          if (!prev?.vipDirect) {
            presenceMap.set(uin, {
              status: info.status || "offline",
              statusText: info.statusText || "",
              vipDirect: false
            });
          }
        }
        hasReceivedInitialPresence = true;
        renderRoster();
        if (activePeerUin) renderChatHeader();
        if (EMBED_UIN) onEmbedPresence();

        if (msg.type === "auth-ok") {
          flushPendingContactHellos();
          scheduleGroupCatchUp();
          if (shouldBroadcastKeyRotated) {
            shouldBroadcastKeyRotated = false;
            broadcastKeyRotatedToContacts();
          }
          // If citizen is invisible, privately light up for online Close Friends
          if (!state.identity.isGuest && state.presence.status === "invisible") {
            broadcastVipPresenceToCloseFriends();
          }
        }
        break;
      }

      case "sealed": {
        let outcome = "ok";
        if (msg.seal) {
          outcome = await handleIncomingSeal(msg.seal, "relay", null, msg.queuedAt || null);
        }
        const mboxId = Number(msg.mailboxId);
        // Only send mailbox-ack when NOT a transient network/storage error (Medium #6)
        if (
          outcome !== "transient_error" &&
          Number.isInteger(mboxId) &&
          mboxId > 0 &&
          ws === sock &&
          sock.readyState === WebSocket.OPEN
        ) {
          sock.send(JSON.stringify({ type: "mailbox-ack", ids: [mboxId] }));
        }
        break;
      }

      case "presence-update": {
        const uin = String(msg.uin || "");
        if (!uin) break;
        const wasOnline = isPeerOnline(uin);
        const nextStatus = msg.status || "offline";
        const nextOnline = ONLINE_STATUSES.has(nextStatus);

        presenceMap.set(uin, {
          status: nextStatus,
          statusText: msg.statusText || "",
          vipDirect: false
        });

        if (hasReceivedInitialPresence && !wasOnline && nextOnline && state.contacts[uin]) {
          playOnlineChime();
          // If we are invisible and this Close Friend just came online, send VIP direct lamp
          if (!state.identity.isGuest && state.presence.status === "invisible" && state.contacts[uin].tier === "close") {
            broadcastVipPresenceToCloseFriends(uin);
          }
        }

        renderRoster();
        if (EMBED_UIN) onEmbedPresence();
        if (activePeerUin === uin) {
          renderChatHeader();
          if (nextOnline && isTrustedForP2P(uin) && state.identity.id < uin) {
            maybeInitiateP2P(uin);
          }
        }
        break;
      }

      case "relay-ack": {
        const reqId = String(msg.reqId || "");
        const groupAck = pendingGroupAcks.get(reqId);
        if (groupAck) {
          groupAck(msg.delivered || "live");
          break;
        }
        const pending = pendingRelayReqs.get(reqId);
        if (pending) {
          pendingRelayReqs.delete(reqId);
          appendOrUpdateMessage(pending.peerUin, {
            id: pending.msgId,
            delivery: msg.delivered || "live",
            _allowLocalAckUpdate: true
          });
          shareMessageWithOwnDevices(pending.peerUin, pending.msgId);
          persistState();
        }
        break;
      }

      case "devices":
        ownDeviceCount = Number(msg.count) || 0;
        break;

      case "pong":
        break;

      case "error": {
        if (msg.error) {
          if (msg.error.includes("臨時訪客") && (msg.error.includes("上限") || msg.error.includes("湧入"))) {
            // Defer to single actionable 4029 close toast so we don't pop duplicate red toasts
            lastWsRateLimitMsg = msg.error;
          } else {
            showToast(msg.error, { variant: "error" });
          }
        }
        break;
      }

      default:
        break;
    }
  };

  sock.onclose = (event) => {
    if (ws !== sock) return;
    ws = null;
    stopWsKeepalive();
    updateWsIndicator(false, false);
    failPendingGroupAcks();

    // Stop infinite reconnect loop on permanent auth rejection OR 4029 guest rate-limit codes (Fix #18 & R4 Medium #3)
    const code = Number(event?.code || 0);
    if (code === 4029) {
      dom.wsLamp.setAttribute("data-status", "away");
      dom.wsLabel.textContent = "點此重試";
      if (dom.wsPill) dom.wsPill.style.cursor = "pointer";
      const rateMsg =
        lastWsRateLimitMsg || "目前連線人數較多觸發頻率保護，已暫停自動重連。";
      lastWsRateLimitMsg = "";
      showToast(rateMsg, {
        variant: "error",
        actionLabel: "手動重試",
        onAction: () => {
          wsReconnectAttempt = 0;
          connectWebSocket();
        },
        duration: 0
      });
      return;
    }

    if (code === 4010 || (code === 4001 && state.identity?.pendingRotation?.signPub)) {
      // 這個門牌剛換鑰：這台若已拿到新鑰就對帳後重連，否則請使用者重新掃碼
      setTimeout(async () => {
        if (!state.identity || state.identity.isGuest) return;
        // 換鑰就是這台發起的：主流程會自己重連，不要插手，否則會搶送下一次換鑰
        if (state.identity.signPub !== sockSignPub || deviceLinkRotating) {
          if (!deviceLinkRotating) connectWebSocket();
          return;
        }
        const outcome = await reconcilePendingKeyRotation();
        if (state.identity.signPub !== sockSignPub || outcome === "deferred") {
          connectWebSocket();
          return;
        }
        dom.wsLamp.setAttribute("data-status", "dnd");
        dom.wsLabel.textContent = "需重新掃碼";
        showToast("這個號碼已在另一台裝置換了新金鑰。請在那台按「加裝置」，再用這台掃碼；這台的對話都還在。", {
          variant: "error",
          duration: 0
        });
      }, state.identity?.pendingRotation?.fromOtherDevice ? 50 : 1500);
      return;
    }

    if (code === 4001 || code === 4002 || code === 4004) {
      dom.wsLamp.setAttribute("data-status", "dnd");
      dom.wsLabel.textContent = "驗證失敗";
      const reasonMsg =
        code === 4004
          ? "伺服器查無此門牌號碼，已停止自動重連。請重新入籍或匯入正確的備份檔。"
          : code === 4001
            ? "這台的金鑰已失效，可能是在另一台裝置換過。請在那台按「加裝置」，再用這台掃碼；這台的對話都還在。"
            : "門牌身分參數無效，已停止自動重連。";
      showToast(reasonMsg, { variant: "error", duration: 7000 });
      return;
    }

    if (!wsIntentionalClose && state.identity) {
      const delay = Math.min(10000, 1200 * Math.pow(1.5, wsReconnectAttempt));
      wsReconnectAttempt += 1;
      wsReconnectTimer = setTimeout(connectWebSocket, delay);
    }
  };

  sock.onerror = () => {
    if (ws !== sock) return;
    // onclose will trigger reconnect
  };
}

async function handleWsChallenge(nonce, targetSock = ws) {
  if (!targetSock || targetSock !== ws || targetSock.readyState !== WebSocket.OPEN || !state.identity) return;

  const signingKey = getSigningKey(state.identity);
  if (state.identity.isGuest) {
    const sig = await signText(
      `ws-auth:guest:${state.identity.id}:${nonce}`,
      signingKey
    );
    ws.send(
      JSON.stringify({
        type: "auth",
        mode: "guest",
        id: state.identity.id,
        signPub: state.identity.signPub,
        encPub: state.identity.encPub,
        targetUin: state.identity.targetUin,
        sig
      })
    );
  } else {
    const sig = await signText(
      `ws-auth:citizen:${state.identity.id}:${nonce}`,
      signingKey
    );
    const watch = Object.values(state.contacts)
      .filter((c) => !c.isGuest)
      .map((c) => c.uin);

    ws.send(
      JSON.stringify({
        type: "auth",
        mode: "citizen",
        id: state.identity.id,
        sig,
        device: getDeviceId(),
        status: state.presence.status || "online",
        statusText: state.presence.statusText || "",
        plazaVisible: Boolean(state.presence.plazaVisible && state.presence.status === "chat"),
        plazaNick: state.presence.plazaNick || state.profile.nick || "",
        plazaTags: state.presence.plazaTags || [],
        watch
      })
    );
  }
}

function sendPresenceUpdate() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !wsAuthed || state.identity?.isGuest) return;
  ws.send(
    JSON.stringify({
      type: "presence",
      status: state.presence.status || "online",
      statusText: state.presence.statusText || "",
      plazaVisible: Boolean(state.presence.plazaVisible && state.presence.status === "chat"),
      plazaNick: state.presence.plazaNick || state.profile.nick || "",
      plazaTags: state.presence.plazaTags || []
    })
  );
  updateWsIndicator(true, true);
  if (state.presence.status === "invisible") {
    closeAllP2P();
    broadcastVipPresenceToCloseFriends();
  } else {
    flushGroupWork();
  }
}

function sendWatchList() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !wsAuthed || state.identity?.isGuest) return;
  const uins = Object.values(state.contacts)
    .filter((c) => !c.isGuest)
    .map((c) => c.uin);
  ws.send(JSON.stringify({ type: "watch", uins }));
}

/** 告訴伺服器這台的畫面有沒有在看；沒在看時有新訊息會補發推播 */
function reportVisibility() {
  if (!state.identity || state.identity.isGuest) return;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "visibility", hidden: document.visibilityState !== "visible" }));
  }
}
document.addEventListener("visibilitychange", reportVisibility);
window.addEventListener("pagehide", reportVisibility);

function startWsKeepalive() {
  stopWsKeepalive();
  wsPingTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      // Exact literal string so Durable Object setWebSocketAutoResponse replies without waking from hibernation
      ws.send('{"type":"ping"}');
    }
  }, 25000);
}

function stopWsKeepalive() {
  if (wsPingTimer) {
    clearInterval(wsPingTimer);
    wsPingTimer = null;
  }
}

function disconnectWebSocket() {
  wsIntentionalClose = true;
  clearTimeout(wsReconnectTimer);
  stopWsKeepalive();
  if (ws) {
    const old = ws;
    ws = null;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try {
      old.close();
    } catch {
      // Ignore
    }
  }
  wsConnected = false;
  wsAuthed = false;
  hasReceivedInitialPresence = false;
  ownDeviceCount = 0;
  lastCatchUpAt = 0;
}

/* ==========================================================================
   Discovery Plaza Tab (Isolated from Private Roster)
   ========================================================================== */

async function refreshPlazaView() {
  dom.plazaCitizenControls.classList.toggle("hidden", Boolean(state.identity?.isGuest));

  try {
    const res = await apiFetch("/api/plaza");
    plazaCache = { bots: res.bots || [], seekers: res.seekers || [] };
    renderPlazaDirectory();
    loadChannelFeed();
  } catch (err) {
    dom.plazaBotsGrid.innerHTML = `<div class="inline-feedback error">${escapeHtml(err.message || "無法讀取開拓廣場。")}</div>`;
  }
}

/* 角色頻道：官方 AI 角色定期發的公開貼文 */
let channelUin = ""; // 空字串是全部
let channelPosts = [];
let channelLoadSeq = 0;

const channelBots = () => plazaCache.bots.filter((b) => b.isBot && b.publicProfile?.house && b.publicProfile.channel);

async function loadChannelFeed({ older = false } = {}) {
  const seq = ++channelLoadSeq;
  const bots = channelBots();
  if (!bots.some((b) => b.uin === channelUin)) channelUin = "";

  dom.channelTabs.innerHTML = "";
  for (const [uin, label] of [["", "全部"], ...bots.map((b) => [b.uin, b.publicProfile.nick])]) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "channel-tab";
    tab.textContent = label;
    tab.setAttribute("aria-pressed", String(uin === channelUin));
    tab.addEventListener("click", () => openChannel(uin));
    dom.channelTabs.appendChild(tab);
  }
  const current = bots.find((b) => b.uin === channelUin)?.publicProfile.channel;
  dom.channelAbout.textContent = current ? `${current.name}：${current.about}` : "AI 角色自己經營的頻道，底下的留言也是角色之間在聊。看到有興趣的可以直接找本人聊。";

  try {
    const before = older ? channelPosts.at(-1)?.id || 0 : 0;
    const res = await apiFetch(`/api/channels?uin=${channelUin}&before=${before}`);
    if (seq !== channelLoadSeq) return;
    channelPosts = older ? [...channelPosts, ...res.posts] : res.posts;
    renderChannelFeed(bots);
    dom.btnChannelMore.classList.toggle("hidden", !res.more);
  } catch (err) {
    if (seq === channelLoadSeq) dom.channelFeed.innerHTML = `<div class="inline-feedback error">${escapeHtml(err.message || "頻道讀取失敗。")}</div>`;
  }
}

function openChannel(uin) {
  channelUin = uin;
  return loadChannelFeed();
}

function renderChannelFeed(bots) {
  dom.channelFeed.innerHTML = channelPosts.length ? "" : `<div class="inline-feedback">這個頻道還沒開張，晚點再來看。</div>`;
  for (const post of channelPosts) {
    const bot = bots.find((b) => b.uin === post.uin);
    if (!bot) continue;
    const { nick, channel } = bot.publicProfile;
    const card = document.createElement("article");
    card.className = "channel-post";
    card.innerHTML = `
      <header><strong>${escapeHtml(nick)}</strong><span>${escapeHtml(channel.name)}</span><time>${escapeHtml(channelTime(post.ts))}</time></header>
      <p>${escapeHtml(post.text)}</p>
      <footer><button type="button" class="btn btn-sm" data-act="talk">跟${escapeHtml(nick)}聊這則</button></footer>`;
    linkOwnSites(card.querySelector("p"));
    card.querySelector('[data-act="talk"]').addEventListener("click", () => talkAboutPost(bot, post));
    if (state.identity?.id === "404") card.querySelector("footer").appendChild(channelDeleteButton("刪除", "post", post.id));
    if (post.replies?.length) card.appendChild(buildChannelReplies(post, bots));
    dom.channelFeed.appendChild(card);
  }
}

const channelTime = (ts) =>
  new Date(ts).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** 其他角色來串門子的留言 */
function buildChannelReplies(post, bots) {
  const box = document.createElement("section");
  box.className = "channel-replies";
  const title = document.createElement("h4");
  title.textContent = `AI 角色留言 ${post.replies.length}`;
  const list = document.createElement("ul");
  for (const reply of post.replies) {
    const item = document.createElement("li");
    const nick = bots.find((b) => b.uin === reply.uin)?.publicProfile.nick || `#${reply.uin}`;
    item.innerHTML = `<header><strong>${escapeHtml(nick)}</strong><time>${escapeHtml(channelTime(reply.ts))}</time></header><span>${escapeHtml(reply.text)}</span>`;
    if (state.identity?.id === "404") item.appendChild(channelDeleteButton("刪這則", "reply", reply.id));
    list.appendChild(item);
  }
  box.append(title, list);
  if (state.identity?.id === "404") box.appendChild(channelDeleteButton("刪整串", "thread", post.id));
  return box;
}

/** 按兩下才刪，避免誤觸 */
function channelDeleteButton(label, kind, id) {
  const del = document.createElement("button");
  del.type = "button";
  del.className = "btn btn-sm";
  del.textContent = label;
  del.addEventListener("click", () => {
    if (del.dataset.armed) return void deleteChannelItem(kind, id);
    del.dataset.armed = "1";
    del.textContent = `再按一次${label}`;
  });
  return del;
}

async function talkAboutPost(bot, post) {
  await upsertContactFromAccount(bot, "bot");
  await persistState();
  sendWatchList();
  renderRoster();
  selectPeerChat(bot.uin);
  const firstLine = post.text.split("\n")[0];
  dom.composerInput.value = `關於你發的「${firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine}」，`;
  dom.composerInput.focus();
  dom.composerInput.dispatchEvent(new Event("input"));
}

async function deleteChannelItem(kind, id) {
  try {
    const ts = Date.now();
    const sig = await signText(`${{ post: "channel-delete", thread: "channel-thread-delete", reply: "channel-reply-delete" }[kind]}:404:${id}:${ts}`, getSigningKey(state.identity));
    await apiFetch("/api/admin/channel-delete", {
      method: "POST",
      body: { uin: "404", kind, id, ts, sig }
    });
    if (kind === "post") channelPosts = channelPosts.filter((p) => p.id !== id);
    else channelPosts = channelPosts.map((p) => ({ ...p, replies: (p.replies || []).filter((r) => (kind === "thread" ? p.id !== id : r.id !== id)) }));
    renderChannelFeed(channelBots());
    showToast("已刪除");
  } catch (err) {
    showToast(err.message || "刪除失敗");
  }
}

function renderPlazaDirectory() {
  const { bots, seekers } = plazaCache;
  dom.plazaBotsCount.textContent = String(bots.length);
  dom.plazaSeekersCount.textContent = String(seekers.length);

  // Section 1: Public AI Nodes & Storefronts
  dom.plazaBotsGrid.innerHTML = "";
  if (bots.length === 0) {
    dom.plazaBotsGrid.innerHTML = `<div class="inline-feedback">目前尚無公開掛牌的 AI 節點或服務門牌。</div>`;
  } else {
    for (const bot of bots) {
      const card = document.createElement("article");
      card.className = "directory-item";

      const nick = bot.publicProfile?.nick || `#${bot.uin}`;
      const bio = bot.publicProfile?.bio || "公開端對端加密服務節點";
      const tags = Array.isArray(bot.publicProfile?.tags) ? bot.publicProfile.tags : [];
      const status = bot.status || "offline";
      const shareUrl = `${window.location.origin}/${bot.uin}`;

      card.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px;">
          <div class="directory-top">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;">
              <span class="lamp" data-status="${escapeHtml(status)}"></span>
              <strong>${escapeHtml(nick)}</strong>
              <span class="uin-code">#${escapeHtml(bot.uin)}</span>
            </div>
            <span class="tag-chip">${bot.isBot ? "AI 節點" : "公開門牌"}</span>
          </div>
          <p class="directory-bio">${escapeHtml(bio)}</p>
          ${tags.length ? `<div class="directory-tags">${tags.map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`).join("")}</div>` : ""}
        </div>
        <div class="directory-actions">
          <button type="button" class="btn btn-sm btn-primary" data-act="chat">加入 AI 夥伴並對話</button>
          <button type="button" class="btn btn-sm" data-act="copy">複製直連網址</button>
        </div>
      `;

      card.querySelector('[data-act="chat"]').addEventListener("click", async () => {
        await upsertContactFromAccount(bot, bot.isBot ? "bot" : "other");
        await persistState();
        sendWatchList();
        renderRoster();
        selectPeerChat(bot.uin);
      });

      if (bot.isBot && bot.publicProfile?.house && bot.publicProfile.channel) {
        const see = document.createElement("button");
        see.type = "button";
        see.className = "btn btn-sm";
        see.textContent = "看頻道";
        see.addEventListener("click", async () => {
          await openChannel(bot.uin); // 換完貼文、頁面長度定了才捲
          $("plaza-channels").scrollIntoView({ block: "start", behavior: "instant" });
        });
        card.querySelector(".directory-actions").appendChild(see);
      }

      card.querySelector('[data-act="copy"]').addEventListener("click", () => {
        copyToClipboard(shareUrl, `已複製直連網址 ${shareUrl}`);
      });

      dom.plazaBotsGrid.appendChild(card);
    }
  }

  // Section 2: Active Free-for-Chat Seekers Radar
  dom.plazaSeekersGrid.innerHTML = "";
  const visibleSeekers = seekers.filter((s) => s.uin !== state.identity?.id);
  dom.plazaSeekersCount.textContent = String(visibleSeekers.length);

  if (visibleSeekers.length === 0) {
    dom.plazaSeekersGrid.innerHTML = `<div class="inline-feedback">目前沒有其他開啟「想聊天」天線的線上公民。你可以點擊上方按鈕開啟自己的天線。</div>`;
  } else {
    for (const seeker of visibleSeekers) {
      const card = document.createElement("article");
      card.className = "directory-item";
      const nick = seeker.nick || `#${seeker.uin}`;
      const tags = Array.isArray(seeker.tags) ? seeker.tags : [];

      card.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px;">
          <div class="directory-top">
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="lamp" data-status="chat"></span>
              <strong>${escapeHtml(nick)}</strong>
              <span class="uin-code">#${escapeHtml(seeker.uin)}</span>
            </div>
            <span class="tag-chip accent">想聊天</span>
          </div>
          <p class="directory-bio">${escapeHtml(seeker.statusText || "天線開啟中，歡迎敲門聊聊。")}</p>
          ${tags.length ? `<div class="directory-tags">${tags.map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`).join("")}</div>` : ""}
        </div>
        <div class="directory-actions">
          <button type="button" class="btn btn-sm btn-knock" data-act="knock">友善敲門</button>
          <button type="button" class="btn btn-sm" data-act="open">直接開啟對話</button>
        </div>
      `;

      const ensureSeekerContact = async () => {
        await upsertContactFromAccount(
          {
            uin: seeker.uin,
            signPub: seeker.signPub,
            encPub: seeker.encPub,
            isBot: false,
            publicProfile: { nick: seeker.nick || `#${seeker.uin}` },
            status: "chat",
            statusText: seeker.statusText || ""
          },
          "other"
        );
        await persistState();
        sendWatchList();
        renderRoster();
        selectPeerChat(seeker.uin);
      };

      card.querySelector('[data-act="knock"]').addEventListener("click", async () => {
        await ensureSeekerContact();
        await sendChatMessage("你好，在開拓廣場看到你的想聊天天線，方便打聲招呼嗎？", "knock");
      });

      card.querySelector('[data-act="open"]').addEventListener("click", async () => {
        await ensureSeekerContact();
      });

      dom.plazaSeekersGrid.appendChild(card);
    }
  }
}

async function handlePublishProfile(clear = false) {
  if (!state.identity || state.identity.isGuest) return;
  showFeedback(dom.profileFeedback, "");

  let publicProfile = null;
  if (!clear) {
    const nick = dom.profileNickInput.value.trim();
    const bio = dom.profileBioInput.value.trim();
    const tags = parseTags(dom.profileTagsInput.value);
    if (!nick) {
      showFeedback(dom.profileFeedback, "請填寫公開掛牌名稱。", "error");
      return;
    }
    publicProfile = { nick, bio, tags };
  }

  try {
    const ts = Date.now();
    const isBotFlag = state.profile.isBot ? 1 : 0;
    const sigPayload = `profile:${state.identity.id}:${ts}:${isBotFlag}:${JSON.stringify(publicProfile)}`;
    const sig = await signText(sigPayload, getSigningKey(state.identity));

    await apiFetch("/api/profile", {
      method: "POST",
      body: {
        uin: state.identity.id,
        ts,
        isBot: Boolean(state.profile.isBot),
        publicProfile,
        sig
      }
    });

    state.profile.publicProfile = publicProfile;
    if (clear) {
      dom.profileNickInput.value = "";
      dom.profileBioInput.value = "";
      dom.profileTagsInput.value = "";
    }
    await persistState();
    showFeedback(dom.profileFeedback, clear ? "已下架公開掛牌。" : "公開掛牌已透過 Ed25519 簽章更新。", "success");
    refreshPlazaView();
  } catch (err) {
    showFeedback(dom.profileFeedback, err.message || "更新公開掛牌失敗。", "error");
  }
}

/* ==========================================================================
   Drawers: Rescue Vault, Invite Wallet, Post-Register, Guest Upgrade, Gift Invite
   ========================================================================== */

async function sendEncryptedVaultToEmail(encryptedObj, rawEmail) {
  const email = String(rawEmail || "").trim();
  if (!email) return { skipped: true };
  if (!state.identity || state.identity.isGuest) {
    throw new Error("僅正式門牌可使用加密備份檔寄送功能");
  }
  const canonicalJson = JSON.stringify({
    format: encryptedObj.format,
    kdf: encryptedObj.kdf,
    iterations: Number(encryptedObj.iterations),
    salt: String(encryptedObj.salt),
    iv: String(encryptedObj.iv),
    ct: String(encryptedObj.ct)
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson));
  const vaultHash = toBase64Url(new Uint8Array(digest));
  const ts = Date.now();
  // Fix Audit #7: 將正規化小寫收件信箱納入簽章綁定
  const sig = await signText(
    `email-vault:${state.identity.id}:${email.toLowerCase()}:${ts}:${vaultHash}`,
    getSigningKey(state.identity)
  );
  const res = await fetch("/api/email-vault", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      uin: state.identity.id,
      email,
      encryptedVault: JSON.parse(canonicalJson),
      ts,
      sig
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    const err = new Error(data.error || `寄送失敗 (HTTP ${res.status})`);
    err.unconfigured = Boolean(data.unconfigured || res.status === 503);
    throw err;
  }
  return { ok: true, provider: data.provider };
}

function buildWebPushNotificationSection(parentEl) {
  if (!state.identity || state.identity.isGuest) return;

  const sec = document.createElement("section");
  sec.className = "drawer-section";
  const hasPushSupport =
    "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const isIosDevice = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const isStandalone =
    window.matchMedia?.("(display-mode: standalone)")?.matches || Boolean(navigator.standalone);

  if (!hasPushSupport) {
    sec.innerHTML = `
      <h4>手機／桌面背景空訊號推播通知</h4>
      <div class="inline-feedback">
        ${
          isIosDevice && !isStandalone
            ? "iPhone / iPad 請先點 Safari 底部分享按鈕選「加入主畫面」，再從桌面上的 TCQ 圖示開啟，即可啟用背景推播通知。"
            : "此瀏覽器環境不支援標準 Web Push 背景推播（建議使用 Chrome / Edge / Firefox / macOS Safari 或安裝桌面版）。"
        }
      </div>
    `;
    parentEl.appendChild(sec);
    return;
  }

  sec.innerHTML = `
    <h4>手機／桌面背景空訊號推播通知</h4>
    <p class="field-hint">開啟後，當你關閉網頁或切到背景收到正式門牌離線留言時，伺服器僅發送 <strong>Content-Length: 0 零明文空訊號</strong> 喚醒裝置，絕不向 Apple / Google 推播閘道洩漏寄件人號碼或對話內容。</p>
    <div class="kv-line"><span class="kv-key">此裝置狀態</span><span class="kv-val" data-role="push-state">檢查中...</span></div>
    <label class="field-hint" style="display:flex;align-items:flex-start;gap:6px;cursor:pointer;margin-top:6px;">
      <input type="checkbox" data-role="chk-guest-wake" style="margin-top:3px;">
      <span>允許免註冊臨時訪客敲門時也發送推播提醒（預設關閉；開啟時每 10 分鐘最多提醒 1 次，註：訪客於你離線時不會留下離線訊息）</span>
    </label>
    <div class="inline-feedback hidden" data-role="push-fb"></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">
      <button type="button" class="btn btn-primary btn-sm" data-role="btn-push-enable">開啟此裝置背景推播</button>
      <button type="button" class="btn btn-sm hidden" data-role="btn-push-test">發送測試推播</button>
      <button type="button" class="btn btn-sm btn-ghost hidden" data-role="btn-push-disable">關閉推播</button>
    </div>
  `;

  const stateEl = sec.querySelector('[data-role="push-state"]');
  const guestWakeChk = sec.querySelector('[data-role="chk-guest-wake"]');
  const fbEl = sec.querySelector('[data-role="push-fb"]');
  const btnEnable = sec.querySelector('[data-role="btn-push-enable"]');
  const btnTest = sec.querySelector('[data-role="btn-push-test"]');
  const btnDisable = sec.querySelector('[data-role="btn-push-disable"]');

  let cachedVapidPub = serverInfo?.vapidPublicKey || "";

  const submitSubscription = async (sub, allowGuest) => {
    const flag = allowGuest ? 1 : 0;
    const ts = Date.now();
    const sig = await signText(
      `push-sub:${state.identity.id}:${sub.endpoint}:${flag}:${ts}`,
      getSigningKey(state.identity)
    );
    await apiFetch("/api/push/subscribe", {
      method: "POST",
      body: {
        uin: state.identity.id,
        endpoint: sub.endpoint,
        allowGuestWake: Boolean(allowGuest),
        ts,
        sig
      }
    });
  };

  const refreshStatus = async () => {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      const endpoint = sub?.endpoint || "";
      const ts = Date.now();
      const sig = await signText(`push-status:${state.identity.id}:${ts}`, getSigningKey(state.identity));
      const res = await apiFetch("/api/push/status", {
        method: "POST",
        body: { uin: state.identity.id, endpoint, ts, sig }
      });
      if (res.vapidPublicKey) cachedVapidPub = res.vapidPublicKey;
      const activeHere = Boolean(sub && res.subscribedCurrent);
      if (guestWakeChk && activeHere) {
        guestWakeChk.checked = Boolean(res.allowGuestWake);
      }
      stateEl.textContent = activeHere
        ? `已啟用（此門牌共綁定 ${res.subscriptionCount} 台裝置）`
        : res.subscriptionCount > 0
          ? `此裝置未開啟（其他 ${res.subscriptionCount} 台裝置已啟用）`
          : "尚未開啟";
      btnEnable.classList.toggle("hidden", activeHere);
      btnTest.classList.toggle("hidden", !activeHere);
      btnDisable.classList.toggle("hidden", !activeHere);
    } catch {
      stateEl.textContent = "無法查詢狀態";
    }
  };

  guestWakeChk?.addEventListener("change", async () => {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return;
      await submitSubscription(sub, guestWakeChk.checked);
      showToast(
        guestWakeChk.checked ? "已開啟臨時訪客敲門背景提醒" : "已關閉臨時訪客背景提醒（僅正式門牌留言推播）",
        { variant: "success" }
      );
    } catch (err) {
      showFeedback(fbEl, err.message || "更新訪客提醒設定失敗。", "error");
    }
  });

  btnEnable.addEventListener("click", async () => {
    btnEnable.disabled = true;
    showFeedback(fbEl, "");
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        throw new Error("瀏覽器通知權限未允許，請在瀏覽器網址列或系統設定開啟通知權限。");
      }
      if (!cachedVapidPub) {
        const info = await apiFetch("/api/info");
        cachedVapidPub = info.vapidPublicKey || "";
      }
      if (!cachedVapidPub) {
        throw new Error("伺服器尚未提供 VAPID 推播公鑰。");
      }
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: fromBase64Url(cachedVapidPub)
        });
      }
      await submitSubscription(sub, Boolean(guestWakeChk?.checked));
      showFeedback(fbEl, "已成功開啟此裝置的零明文空訊號背景推播！", "success");
      showToast("背景空訊號推播已開啟", { variant: "success" });
      await refreshStatus();
    } catch (err) {
      showFeedback(fbEl, err.message || "開啟背景推播失敗。", "error");
    } finally {
      btnEnable.disabled = false;
    }
  });

  btnTest.addEventListener("click", async () => {
    btnTest.disabled = true;
    showFeedback(fbEl, "");
    try {
      const ts = Date.now();
      const sig = await signText(`push-test:${state.identity.id}:${ts}`, getSigningKey(state.identity));
      const res = await apiFetch("/api/push/test", {
        method: "POST",
        body: { uin: state.identity.id, ts, sig }
      });
      // 把每一段的狀態都列出來，沒收到通知時看得出卡在哪
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription().catch(() => null);
      let hereHost = "";
      try {
        hereHost = sub ? new URL(sub.endpoint).hostname : "";
      } catch {
        // Ignore
      }
      const lines = (res.results || []).map(
        (r) => `${r.host || "?"} 回應 ${r.status || "連不上"}${r.reason ? `（${r.reason}）` : ""}`
      );
      const diag = [
        `伺服器登記 ${(res.results || []).length} 台`,
        ...lines,
        `這台的通知權限：${typeof Notification === "undefined" ? "不支援" : Notification.permission}`,
        `這台的訂閱：${hereHost || "沒有"}`,
        `主畫面版：${window.matchMedia("(display-mode: standalone)").matches || navigator.standalone ? "是" : "否"}`
      ].join("；");
      showFeedback(
        fbEl,
        res.sent > 0
          ? `已向 ${res.sent} 台裝置送出測試通知。iPhone 會直接跳出；電腦上如果 TCQ 正開在最前面不會跳，切到別的視窗再試。〔${diag}〕`
          : `沒有送出去。請按「關閉」後再重新開啟一次背景推播。〔${diag}〕`,
        res.sent > 0 ? "success" : "error"
      );
    } catch (err) {
      showFeedback(fbEl, err.message || "發送測試推播失敗。", "error");
    } finally {
      btnTest.disabled = false;
    }
  });

  btnDisable.addEventListener("click", async () => {
    btnDisable.disabled = true;
    showFeedback(fbEl, "");
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      const endpoint = sub?.endpoint || "";
      const ts = Date.now();
      const sig = await signText(
        `push-unsub:${state.identity.id}:${endpoint || "ALL"}:${ts}`,
        getSigningKey(state.identity)
      );
      await apiFetch("/api/push/unsubscribe", {
        method: "POST",
        body: { uin: state.identity.id, endpoint, ts, sig }
      });
      if (sub) {
        await sub.unsubscribe().catch(() => {});
      }
      showFeedback(fbEl, "已關閉此裝置的背景推播訂閱。", "success");
      await refreshStatus();
    } catch (err) {
      showFeedback(fbEl, err.message || "關閉推播失敗。", "error");
    } finally {
      btnDisable.disabled = false;
    }
  });

  parentEl.appendChild(sec);
  refreshStatus();
}

function downloadRescueVaultFile(encryptedObj, filename = null) {
  const blob = new Blob([JSON.stringify(encryptedObj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || `tcq-${state.identity?.id || "vault"}.tcqkey`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildLegacyInstantLockBox(parentEl, onLocked = null) {
  const lockWrap = document.createElement("div");
  lockWrap.style.marginTop = "10px";
  lockWrap.innerHTML = `
    <div data-role="lock-step1">
      <button type="button" class="btn btn-sm" data-role="arm-lock">我先前已下載過備份檔，立即鎖定本機私鑰</button>
    </div>
    <div class="inline-feedback hidden" data-role="lock-step2" style="margin-top:8px;">
      <div style="margin-bottom:8px;">確定先前已妥善保存備份檔（.tcqkey）？鎖定後此瀏覽器將無法再匯出舊私鑰（未來仍可透過線上換發新金鑰重新備份）。</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="btn btn-primary btn-sm" data-role="confirm-lock">確認立即鎖定私鑰</button>
        <button type="button" class="btn btn-sm" data-role="cancel-lock">取消</button>
      </div>
    </div>
  `;
  const s1 = lockWrap.querySelector('[data-role="lock-step1"]');
  const s2 = lockWrap.querySelector('[data-role="lock-step2"]');
  const confirmBtn = lockWrap.querySelector('[data-role="confirm-lock"]');

  lockWrap.querySelector('[data-role="arm-lock"]').addEventListener("click", () => {
    s1.classList.add("hidden");
    s2.classList.remove("hidden");
  });
  lockWrap.querySelector('[data-role="cancel-lock"]').addEventListener("click", () => {
    s2.classList.add("hidden");
    s1.classList.remove("hidden");
  });
  confirmBtn.addEventListener("click", async () => {
    confirmBtn.disabled = true;
    confirmBtn.textContent = "正在鎖定私鑰...";
    try {
      await upgradeIdentityToNonExtractable(state.identity);
      ephemeralBackupJwks = null;
      await persistState({ mergeDisk: false });
      showToast("本機私鑰已鎖定為不可匯出 CryptoKey 防竊狀態", { variant: "success" });
      if (typeof onLocked === "function") {
        onLocked();
      }
    } catch (err) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = "確認立即鎖定私鑰";
      showToast(err.message || "鎖定私鑰失敗", { variant: "error" });
    }
  });
  parentEl.appendChild(lockWrap);
}

/** 雲端已有備份、但密碼對不上時丟出，畫面會問要不要用這台的資料取代 */
class DrivePasswordMismatch extends Error {}

/** 換鑰前先確認 Google Drive 這邊沒問題，並備妥同步用的金鑰 */
async function prepareDriveBackup(token, password, replaceRemote) {
  const uin = state.identity.id;
  const found = await findDriveBackup(token, uin);
  await copyHiddenBackup(token, uin, found);
  if (found.data && !replaceRemote) {
    const env = await downloadDriveJson(token, found.data.id);
    let unlocked;
    try {
      unlocked = await unlockDriveSyncSnapshotWithPassphrase(env, password);
    } catch {
      throw new DrivePasswordMismatch("你的 Google Drive 裡已經有備份，用的是另一組密碼。");
    }
    await mergeCloudSnapshotIntoCurrentState(unlocked.snapshot);
    return { ...unlocked, found };
  }
  return { ...(await deriveNonExtractableSyncKey(password)), found };
}

async function saveBackupToDrive(token, drive, vault) {
  // 自動同步若正在寫，等它寫完，免得舊密碼的內容蓋回來
  for (let i = 0; gdriveSyncInFlight && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
  const uin = state.identity.id;
  const vaultId = await saveDriveFile(token, uin, "vault", vault, drive.found);
  gdriveCfg = {
    enabled: true,
    uin,
    saltB64: drive.saltB64,
    iterations: drive.iterations,
    syncKey: drive.syncKey,
    hasRemoteIdVault: true,
    visible: true,
    folderId: drive.found.folderId,
    lastSyncedAt: 0
  };
  await saveGdriveSyncConfig();
  if (!(await pushSnapshotToGoogleDriveNow({ found: drive.found }))) throw new Error("對話沒有上傳，請再試一次");
  // 讀回來確認真的存好了，才清掉以前放在隱藏空間的那份
  if ((await downloadDriveJson(token, vaultId)).ct !== vault.ct) throw new Error("存進去的內容不對，請再試一次");
  await deleteHiddenBackup(token, uin).catch(() => {});
}

/** 信件附件上限 240 KB：先拿掉照片與檔案，還是太大就只留號碼和好友 */
async function encryptVaultForEmail(payload, password) {
  const chats = {};
  for (const [uin, list] of Object.entries(payload.chats || {})) {
    chats[uin] = list.map((m) => (m?.file?.dataB64 ? { ...m, file: { ...m.file, dataB64: "", dataOmittedFromCloud: true } } : m));
  }
  const slim = { ...payload, chats, archivedGuests: [] };
  const vault = await encryptRescueVault(slim, password);
  if (JSON.stringify(vault).length < 230 * 1024) return vault;
  return encryptRescueVault({ ...slim, chats: {} }, password);
}

/**
 * 做一次備份：同一組密碼，存到選擇的每個地方。
 * 私鑰已鎖定時會先換一把新的（好友不用重加），所以要全部備妥才換。
 */
async function performBackup({ password, toFile, toDrive, email, botJson, replaceRemote, onStep }) {
  // Google 視窗必須在點擊當下打開，前面不能有其他等待
  const token = toDrive
    ? getCachedDriveAccessToken() ||
      (await authorizeGoogleDrivePopup({ clientId: resolveGoogleClientId(), prompt: "select_account" }))
    : "";
  onStep("備份中...");
  const drive = toDrive ? await prepareDriveBackup(token, password, replaceRemote) : null;

  let jwks = getExportableJwks();
  if (!jwks) {
    deviceLinkRotating = true;
    try {
      jwks = await rotateKeysForDeviceLink();
    } finally {
      deviceLinkRotating = false;
    }
  }

  const payload = {
    ...state,
    backup: { neededAt: 0, doneAt: Date.now() },
    identity: {
      id: state.identity.id,
      isGuest: false,
      signPub: state.identity.signPub,
      encPub: state.identity.encPub,
      signPrivJwk: jwks.signPrivJwk,
      encPrivJwk: jwks.encPrivJwk
    }
  };
  const vault = await encryptRescueVault(payload, password);
  const results = [];
  const attempt = async (okText, failText, run) => {
    try {
      await run();
      results.push({ ok: true, text: okText });
    } catch (err) {
      results.push({ ok: false, text: `${failText}：${err?.message || "請再試一次"}` });
    }
  };

  if (toFile) {
    await attempt(`備份檔已下載：tcq-${state.identity.id}.tcqkey`, "備份檔沒有下載成功", async () =>
      downloadRescueVaultFile(vault, `tcq-${state.identity.id}.tcqkey`)
    );
  }
  if (botJson) {
    await attempt(`AI Bot 金鑰檔已下載：tcq-bot-${state.identity.id}.json`, "AI Bot 金鑰檔沒有下載成功", async () =>
      downloadRescueVaultFile(
        {
          uin: state.identity.id,
          signPub: state.identity.signPub,
          encPub: state.identity.encPub,
          signPrivJwk: jwks.signPrivJwk,
          encPrivJwk: jwks.encPrivJwk,
          unusedInvites: getUnusedInvites().map((i) => i.code),
          serverUrl: window.location.origin,
          updatedAt: new Date().toISOString()
        },
        `tcq-bot-${state.identity.id}.json`
      )
    );
  }
  if (drive) {
    await attempt("已存到你的 Google Drive，在「TCQ 備份」資料夾，之後會自動更新", "Google Drive 沒有存成功", () =>
      saveBackupToDrive(token, drive, vault)
    );
  }
  if (email) {
    await attempt(`已寄到 ${email}，請去信箱確認有收到（也看一下垃圾信）`, "Email 沒有寄成功", async () =>
      sendEncryptedVaultToEmail(await encryptVaultForEmail(payload, password), email)
    );
  }

  const saved = results.some((r) => r.ok && !r.text.startsWith("AI Bot"));
  if (saved) {
    await upgradeIdentityToNonExtractable(state.identity);
    state.backup = { neededAt: 0, doneAt: Date.now() };
    await persistState({ mergeDisk: false });
  }
  // 有任何一項失敗就先留著鑰匙，重試時不必再換鑰（換了會讓剛存好的那份失效）
  if (results.every((r) => r.ok)) ephemeralBackupJwks = null;
  renderBackupBanner();
  return { saved, results };
}

/** 備份表單：一組密碼、勾選要放哪裡、一顆按鈕 */
function buildBackupForm(parentEl, { showBotKey = false, onDone = null } = {}) {
  const sec = document.createElement("section");
  sec.className = "drawer-section backup-section";
  sec.innerHTML = `
    <form class="gate-form" data-role="backup-form" novalidate>
      <input type="text" name="username" autocomplete="username" value="TCQ #${escapeHtml(state.identity.id)}" class="sr-only" tabindex="-1" aria-hidden="true" readonly>
      <div class="field">
        <label class="field-label" for="backup-pass">設一組備份密碼</label>
        <div class="backup-pass-row">
          <input id="backup-pass" type="password" name="backupPass" class="input" autocomplete="new-password" aria-describedby="backup-pass-hint">
          <button type="button" class="btn" data-role="show-pass" aria-pressed="false">顯示</button>
        </div>
        <span class="field-hint" id="backup-pass-hint">至少 8 個字，要有英文和數字。忘了我們救不回來，請記好。</span>
      </div>
      <fieldset class="backup-places">
        <legend class="field-label">備份放哪裡（可以多選）</legend>
        <label><input type="checkbox" name="toFile" checked> <span>下載成檔案</span></label>
        <label class="hidden" data-role="drive-opt"><input type="checkbox" name="toDrive"> <span>存到我的 Google Drive<small>換裝置最方便，對話也會自動更新。放在「TCQ 備份」資料夾，請不要刪掉</small></span></label>
        <label class="hidden" data-role="email-opt"><input type="checkbox" name="toEmail"> <span>寄到我的 Email<small>寄出後我們不留信箱</small></span></label>
        <input type="email" name="email" class="input hidden" placeholder="name@example.com" autocomplete="email" aria-label="收件 Email">
      </fieldset>
      ${
        showBotKey
          ? `<details class="drawer-more"><summary>要給自己的 AI 用</summary>
              <label class="backup-bot"><input type="checkbox" name="alsoBotJson"> <span>同步下載自架 AI Bot 身分金鑰檔（<a href="/sdk/" target="_blank" rel="noopener">教學</a>）</span></label></details>`
          : ""
      }
      <div class="inline-feedback hidden" data-role="fb" role="alert"></div>
      <button type="button" class="btn hidden" data-role="replace">用這台的資料取代雲端備份</button>
      <button type="submit" class="btn btn-primary btn-lg">完成備份</button>
    </form>
  `;
  parentEl.appendChild(sec);

  const form = sec.querySelector("form");
  const el = form.elements;
  const fb = sec.querySelector('[data-role="fb"]');
  const submitBtn = sec.querySelector('button[type="submit"]');
  const replaceBtn = sec.querySelector('[data-role="replace"]');
  const showBtn = sec.querySelector('[data-role="show-pass"]');

  const showPlaces = () => {
    sec.querySelector('[data-role="drive-opt"]').classList.toggle("hidden", !resolveGoogleClientId());
    sec.querySelector('[data-role="email-opt"]').classList.toggle("hidden", !serverInfo?.emailVaultEnabled);
    if (gdriveCfg?.enabled && resolveGoogleClientId()) el.toDrive.checked = true;
  };
  showPlaces();
  if (!serverInfo) {
    apiFetch("/api/info")
      .then((info) => {
        serverInfo = info;
        showPlaces();
      })
      .catch(() => {});
  }
  el.toEmail.addEventListener("change", () => {
    el.email.classList.toggle("hidden", !el.toEmail.checked);
    if (el.toEmail.checked) el.email.focus();
  });
  showBtn.addEventListener("click", () => {
    const show = el.backupPass.type === "password";
    el.backupPass.type = show ? "text" : "password";
    showBtn.textContent = show ? "隱藏" : "顯示";
    showBtn.setAttribute("aria-pressed", String(show));
  });

  const run = async (replaceRemote) => {
    const password = el.backupPass.value;
    const email = el.toEmail.checked ? el.email.value.trim() : "";
    const weak = checkBackupPassword(password);
    let problem = weak;
    if (!problem && !el.toFile.checked && !el.toDrive.checked && !el.toEmail.checked) problem = "請至少選一個放備份的地方。";
    if (!problem && el.toEmail.checked && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) problem = "請填正確的 Email。";
    if (problem) {
      showFeedback(fb, problem, "error");
      (weak ? el.backupPass : el.email).focus();
      return;
    }
    replaceBtn.classList.add("hidden");
    submitBtn.disabled = true;
    submitBtn.textContent = "備份中...";
    showFeedback(fb, "");
    try {
      const { saved, results } = await performBackup({
        password,
        toFile: el.toFile.checked,
        toDrive: el.toDrive.checked,
        email,
        botJson: Boolean(el.alsoBotJson?.checked),
        replaceRemote,
        onStep: (text) => {
          submitBtn.textContent = text;
        }
      });
      const failed = results.filter((r) => !r.ok);
      if (saved && !failed.length) {
        renderBackupDone(sec, results, onDone);
        return;
      }
      // 已經成功的取消勾選，再按一次只補沒成功的
      showFeedback(fb, results.map((r) => `${r.ok ? "✓" : "✕"} ${r.text}`).join("\n"), "error");
      fb.style.whiteSpace = "pre-line";
      for (const r of results.filter((x) => x.ok)) {
        if (r.text.startsWith("備份檔")) el.toFile.checked = false;
        if (r.text.startsWith("AI Bot")) el.alsoBotJson.checked = false;
        if (r.text.startsWith("已存到")) el.toDrive.checked = false;
        if (r.text.startsWith("已寄到")) el.toEmail.checked = false;
      }
    } catch (err) {
      const mismatch = err instanceof DrivePasswordMismatch;
      replaceBtn.classList.toggle("hidden", !mismatch);
      showFeedback(
        fb,
        mismatch
          ? `${err.message}請改用那一組。忘記的話，可以用這台的資料取代：雲端有、這台沒有的對話會消失，其他裝置要重新開啟同步。`
          : err?.message || "備份沒有完成，請再試一次。",
        "error"
      );
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "完成備份";
    }
  };
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    run(false);
  });
  replaceBtn.addEventListener("click", () => run(true));
  return sec;
}

function driveFolderLink() {
  const href = driveFolderUrl(gdriveCfg?.folderId);
  return href ? `<a class="btn backup-drive-link" href="${escapeHtml(href)}" target="_blank" rel="noopener">在 Google Drive 打開看看</a>` : "";
}

function renderBackupDone(sec, results, onDone) {
  const url = `${window.location.origin}/${state.identity.id}`;
  sec.innerHTML = `
    <h4 tabindex="-1">備份好了</h4>
    <ul class="backup-done">${results.map((r) => `<li>${escapeHtml(r.text)}</li>`).join("")}</ul>
    ${results.some((r) => r.text.startsWith("已存到")) ? driveFolderLink() : ""}
    <button type="button" class="btn btn-primary btn-lg" data-role="share">複製我的網址，傳給朋友</button>
    <p class="mono backup-url">${escapeHtml(url)}</p>
  `;
  sec.querySelector('[data-role="share"]').addEventListener("click", () => copyToClipboard(url, "網址已複製，貼給朋友就能聊"));
  sec.querySelector("h4").focus({ preventScroll: true });
  sec.scrollIntoView({ block: "start" });
  onDone?.();
}

function buildVaultBackupSection(parentEl, { showInstantLockOption = false, onLocked = null } = {}) {
  if (state.identity?.pendingRotation?.signPub) {
    const rotateSec = document.createElement("section");
    rotateSec.className = "drawer-section";
    rotateSec.innerHTML = `
      <h4>上次的備份還沒做完</h4>
      <p>網路中斷，號碼的鑰匙換到一半。按一下接續完成，再重新備份。</p>
      <div class="inline-feedback hidden" data-role="rot-fb"></div>
      <button type="button" class="btn btn-primary" data-role="btn-resume-rot">接續完成</button>
    `;
    const rotFb = rotateSec.querySelector('[data-role="rot-fb"]');
    const resumeBtn = rotateSec.querySelector('[data-role="btn-resume-rot"]');
    resumeBtn.addEventListener("click", async () => {
      resumeBtn.disabled = true;
      resumeBtn.textContent = "處理中...";
      showFeedback(rotFb, "");
      const outcome = await reconcilePendingKeyRotation();
      if (outcome === "committed") {
        disconnectWebSocket();
        connectWebSocket();
        openVaultDrawer();
        return;
      }
      if (outcome === "cleared_confirmed_old" || outcome === "stale") {
        openVaultDrawer();
        return;
      }
      showFeedback(
        rotFb,
        "網路還是不穩，請稍後再按一次。",
        "error"
      );
      resumeBtn.disabled = false;
      resumeBtn.textContent = "接續完成";
    });
    parentEl.appendChild(rotateSec);
    return;
  }

  const heading = document.createElement("h4");
  heading.textContent = "備份";
  const sec = buildBackupForm(parentEl, { showBotKey: true, onDone: onLocked });
  sec.prepend(heading);
  if (getExportableJwks()) {
    if (showInstantLockOption) buildLegacyInstantLockBox(sec, onLocked);
    return;
  }
  const note = document.createElement("p");
  note.className = "field-hint";
  note.textContent = "每次重新備份都會換一把新鑰匙，以前的備份檔就不能用了，留最新的那份就好。";
  heading.after(note);
  buildChatArchiveSection(parentEl);
}

function buildChatArchiveSection(parentEl) {
  // 2. Contacts & Chat History Encrypted Archive (.tcqarchive)
  const sec = document.createElement("details");
  sec.className = "drawer-section drawer-more";
  sec.innerHTML = `
    <summary>只匯出好友和對話（不含號碼鑰匙）</summary>
    <p class="field-hint">這個檔案不能拿來登入，只是留一份紀錄。</p>
    <form class="gate-form" data-role="archive-form" novalidate>
      <div class="field">
        <label class="field-label">密碼（至少 8 個字，英文加數字）</label>
        <input type="password" name="pass1" class="input input-sm" placeholder="" autocomplete="new-password" required>
      </div>
      <div class="inline-feedback hidden" data-role="fb"></div>
      <button type="submit" class="btn btn-sm">匯出加密聯絡人與對話封存（.tcqarchive）</button>
    </form>
  `;

  const form = sec.querySelector('[data-role="archive-form"]');
  const fb = sec.querySelector('[data-role="fb"]');
  const submitBtn = sec.querySelector('button[type="submit"]');

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const p1 = form.elements.pass1.value;
    const weak = checkBackupPassword(p1);
    if (weak) {
      showFeedback(fb, weak, "error");
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = "正在加密封存...";
    showFeedback(fb, "");
    try {
      const archivePayload = {
        archiveOnly: true,
        uin: state.identity.id,
        exportedAt: Date.now(),
        profile: state.profile,
        contacts: state.contacts,
        blockedUins: state.blockedUins || {},
        invites: state.invites,
        groups: state.groups,
        chats: Object.fromEntries(Object.entries(state.chats).map(([uin, list]) => [uin, withoutBurn(list)]))
      };
      const encrypted = await encryptRescueVault(archivePayload, p1);
      downloadRescueVaultFile(encrypted, `tcq-${state.identity.id}-archive.tcqarchive`);
      showFeedback(fb, "聯絡人與對話加密封存檔已下載。", "success");
      showToast("加密封存檔已下載", { variant: "success" });
    } catch (err) {
      showFeedback(fb, err.message || "加密封存失敗。", "error");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "匯出加密聯絡人與對話封存（.tcqarchive）";
    }
  });

  parentEl.appendChild(sec);
}

function openLegacyKeyUpgradeDrawer() {
  if (!state.identity || state.identity.isGuest) return;
  const legacyJwks =
    ephemeralBackupJwks?.id === state.identity.id
      ? ephemeralBackupJwks
      : state.identity.signPrivJwk && state.identity.encPrivJwk
        ? {
            id: state.identity.id,
            signPrivJwk: state.identity.signPrivJwk,
            encPrivJwk: state.identity.encPrivJwk
          }
        : null;
  if (!legacyJwks) return;

  openDrawer(`安全升級提醒 · 門牌 #${state.identity.id}`, (body) => {
    const notice = document.createElement("section");
    notice.className = "drawer-section";
    notice.innerHTML = `
      <div class="inline-feedback">
        安全升級提醒：請先設定密碼下載備份檔，下載完成後系統才會將此瀏覽器內的私鑰鎖定為不可匯出（CryptoKey）防竊狀態。
      </div>
      <p class="field-hint">在尚未完成備份或確認鎖定前，系統不會主動刪除你原本可匯出的私鑰，以確保舊版門牌不會遺失救援機會。</p>
    `;
    body.appendChild(notice);

    buildVaultBackupSection(body, {
      showInstantLockOption: true,
      onLocked: () => {
        setTimeout(() => {
          if (dom.drawerPanel.classList.contains("open")) {
            closeDrawer();
          }
        }, 1200);
      }
    });
  }, { keepBackupJwks: true });
}

/* ==========================================================================
   Optional BYOC Google Drive Auto-Sync (Client-Side AES-256-GCM -> appDataFolder)
   ========================================================================== */

function resolveGoogleClientId() {
  const fromServer = String(serverInfo?.googleDriveClientId || "").trim();
  if (fromServer) return fromServer;
  return getStoredCustomClientId();
}

function formatDateTimeShort(ts) {
  if (!ts) return "尚未同步";
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}:${ss}`;
}

async function loadGdriveSyncConfigForCurrentUin() {
  if (!state.identity || state.identity.isGuest) {
    gdriveCfg = null;
    return null;
  }
  try {
    const saved = await dbGet(DB_KEY_GDRIVE_PREFIX + state.identity.id);
    if (
      saved &&
      saved.uin === state.identity.id &&
      saved.saltB64 &&
      isCryptoKey(saved.syncKey)
    ) {
      gdriveCfg = saved;
      return gdriveCfg;
    }
  } catch {
    // Ignore
  }
  gdriveCfg = null;
  return null;
}

async function saveGdriveSyncConfig() {
  if (!gdriveCfg || !gdriveCfg.uin) return;
  await dbSet(DB_KEY_GDRIVE_PREFIX + gdriveCfg.uin, gdriveCfg);
}

function buildCurrentCloudSnapshot() {
  if (!state.identity || state.identity.isGuest) return null;
  const slimChats = {};
  const maxCloudB64Len = Math.ceil(CLOUD_SYNC_INLINE_FILE_LIMIT * 1.38);
  for (const [peerId, list] of Object.entries(state.chats || {})) {
    if (!Array.isArray(list)) continue;
    slimChats[peerId] = withoutBurn(list).map((m) => {
      if (m?.kind === "file" && m.file?.dataB64 && m.file.dataB64.length > maxCloudB64Len) {
        return {
          ...m,
          file: {
            name: m.file.name,
            mime: m.file.mime,
            size: m.file.size,
            dataB64: "",
            dataOmittedFromCloud: true
          }
        };
      }
      return m;
    });
  }
  return {
    v: 1,
    uin: state.identity.id,
    signPub: state.identity.signPub,
    updatedAt: Date.now(),
    profile: state.profile,
    contacts: state.contacts,
    archivedGuests: state.archivedGuests || [],
    blockedUins: state.blockedUins || {},
    invites: state.invites || [],
    inviteClaimEligibleAt: state.inviteClaimEligibleAt || null,
    groups: state.groups,
    groupPeers: state.groupPeers,
    chats: slimChats
  };
}

async function mergeCloudSnapshotIntoCurrentState(snap) {
  if (!snap || typeof snap !== "object") return { addedContacts: 0, addedMsgs: 0 };
  if (!state.identity || state.identity.isGuest) return { addedContacts: 0, addedMsgs: 0 };
  if (String(snap.uin || "") !== String(state.identity.id)) {
    throw new Error(`雲端備份所屬門牌（#${snap.uin || "?"}）與目前登入門牌（#${state.identity.id}）不符`);
  }

  let addedContacts = 0;
  let addedMsgs = 0;

  if (snap.profile?.nick && (!state.profile.nick || state.profile.nick.startsWith("公民 "))) {
    state.profile.nick = sanitizeNick(snap.profile.nick) || state.profile.nick;
  }

  // Merge blockedUins
  if (snap.blockedUins && typeof snap.blockedUins === "object") {
    if (!state.blockedUins) state.blockedUins = {};
    for (const [k, v] of Object.entries(snap.blockedUins)) {
      if (!state.blockedUins[k] && !unblockedInThisTab.has(k)) {
        state.blockedUins[k] = v;
        delete state.contacts[k];
      }
    }
  }

  // Merge contacts (never overwrite an already-pinned public key locally without directory lookup)
  if (snap.contacts && typeof snap.contacts === "object") {
    for (const [peerId, cloudContact] of Object.entries(snap.contacts)) {
      if (!cloudContact || state.blockedUins?.[peerId]) continue;
      const localC = state.contacts[peerId];
      if (!localC) {
        state.contacts[peerId] = { ...cloudContact, uin: peerId };
        addedContacts++;
      } else {
        if (!localC.signPub && cloudContact.signPub) localC.signPub = cloudContact.signPub;
        if (!localC.encPub && cloudContact.encPub) localC.encPub = cloudContact.encPub;
        if ((!localC.nick || localC.nick.startsWith("#") || localC.nick.startsWith("訪客 ")) && cloudContact.nick) {
          localC.nick = sanitizeNick(cloudContact.nick) || localC.nick;
        }
      }
    }
  }

  // Merge invites by code
  if (Array.isArray(snap.invites)) {
    const byCode = new Map((state.invites || []).map((i) => [i.code, i]));
    for (const ci of snap.invites) {
      if (!ci?.code) continue;
      const existing = byCode.get(ci.code);
      if (!existing) {
        state.invites.push({ ...ci });
        byCode.set(ci.code, ci);
      } else {
        if (ci.used) existing.used = true;
        if (!existing.giftedTo && ci.giftedTo) existing.giftedTo = ci.giftedTo;
      }
    }
  }

  // Merge archivedGuests
  if (Array.isArray(snap.archivedGuests) && snap.archivedGuests.length > 0) {
    if (!Array.isArray(state.archivedGuests)) state.archivedGuests = [];
    const seenArch = new Set(state.archivedGuests.map((a) => a?.contact?.uin).filter(Boolean));
    for (const entry of snap.archivedGuests) {
      const u = entry?.contact?.uin;
      if (!u || seenArch.has(u) || state.contacts[u]) continue;
      state.archivedGuests.push(entry);
      seenArch.add(u);
    }
    if (state.archivedGuests.length > MAX_ARCHIVED_GUESTS) {
      state.archivedGuests = state.archivedGuests.slice(0, MAX_ARCHIVED_GUESTS);
    }
  }

  mergeGroupsFrom(snap.groups, snap.groupPeers);

  // Merge chat messages deduplicated by msg.id and sorted chronologically
  if (snap.chats && typeof snap.chats === "object") {
    for (const [peerId, cloudMsgs] of Object.entries(snap.chats)) {
      if (!Array.isArray(cloudMsgs) || cloudMsgs.length === 0) continue;
      if (state.blockedUins?.[peerId]) continue;
      const localList = state.chats[peerId] || [];
      const seenIds = new Set(localList.map((m) => m.id));
      let touched = false;
      for (const cm of cloudMsgs) {
        if (cm && cm.id && !seenIds.has(cm.id) && !isWipedGroupMessage(peerId, cm)) {
          localList.push(cm);
          seenIds.add(cm.id);
          addedMsgs++;
          touched = true;
        }
      }
      if (touched) {
        localList.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
        if (localList.length > 300) {
          localList.splice(0, localList.length - 300);
        }
        state.chats[peerId] = localList;
      }
    }
  }

  await persistState({ broadcast: true, mergeDisk: true, skipCloudPush: true });
  renderSelfCard();
  renderInviteCount();
  renderRoster();
  if (hasChat(activePeerUin) && currentNav === "chat") {
    renderChatHeader();
    renderChatTimeline();
  }
  if (addedContacts > 0) {
    sendWatchList();
    refreshAllContactsFromDirectory().catch(() => {});
  }
  return { addedContacts, addedMsgs };
}

async function ensureDriveAccessToken({ interactive = false } = {}) {
  const cached = getCachedDriveAccessToken();
  if (cached) return cached;
  if (!interactive) return "";
  const clientId = resolveGoogleClientId();
  return authorizeGoogleDrivePopup({ clientId, prompt: "select_account" });
}

/** 剛寫過檔案的話把 found 傳進來，不必再查一次清單 */
async function pushSnapshotToGoogleDriveNow({ interactive = false, found = null } = {}) {
  if (!state.identity || state.identity.isGuest) return false;
  if (!gdriveCfg?.enabled || !isCryptoKey(gdriveCfg.syncKey)) return false;
  if (gdriveSyncInFlight) return false;

  const token = await ensureDriveAccessToken({ interactive });
  if (!token) return false;

  gdriveSyncInFlight = true;
  try {
    const uin = state.identity.id;
    const cfg = gdriveCfg;
    found ||= await findDriveBackup(token, uin);
    if (!cfg.visible) await copyHiddenBackup(token, uin, found);
    const envelope = await encryptDriveSyncSnapshot(
      buildCurrentCloudSnapshot(),
      cfg.syncKey,
      cfg.saltB64,
      cfg.iterations
    );
    await saveDriveFile(token, uin, "data", envelope, found);
    cfg.folderId = found.folderId;
    if (found.vault) {
      cfg.visible = true;
      cfg.vaultId = found.vault.id;
    } else if (cfg.visible && cfg.hasRemoteIdVault && (await isDriveFileGone(token, cfg.vaultId))) {
      // 使用者把號碼備份刪掉了
      cfg.hasRemoteIdVault = false;
      cfg.vaultMissing = true;
      markBackupNeeded();
      await persistState({ mergeDisk: false, skipCloudPush: true });
      renderBackupBanner();
    }
    gdriveCfg.lastSyncedAt = Date.now();
    await saveGdriveSyncConfig();
    return true;
  } finally {
    gdriveSyncInFlight = false;
  }
}

async function pullAndMergeFromGoogleDriveNow({ interactive = false } = {}) {
  if (!state.identity || state.identity.isGuest) return { found: false, addedContacts: 0, addedMsgs: 0 };
  if (!gdriveCfg?.enabled || !isCryptoKey(gdriveCfg.syncKey)) {
    return { found: false, addedContacts: 0, addedMsgs: 0 };
  }
  if (gdriveSyncInFlight) return { found: false, addedContacts: 0, addedMsgs: 0 };

  const token = await ensureDriveAccessToken({ interactive });
  if (!token) {
    throw new Error("尚未取得 Google Drive 存取授權");
  }

  gdriveSyncInFlight = true;
  try {
    const found = await findDriveBackup(token, state.identity.id);
    if (!gdriveCfg.visible) await copyHiddenBackup(token, state.identity.id, found);
    if (!found.data) {
      return { found: false, addedContacts: 0, addedMsgs: 0 };
    }
    const envelope = await downloadDriveJson(token, found.data.id);
    const snap = await decryptDriveSyncSnapshotWithKey(envelope, gdriveCfg.syncKey);
    const stats = await mergeCloudSnapshotIntoCurrentState(snap);
    gdriveCfg.lastSyncedAt = Date.now();
    await saveGdriveSyncConfig();
    return { found: true, ...stats };
  } finally {
    gdriveSyncInFlight = false;
  }
}

function scheduleAutoGoogleDrivePush(delayMs = 8000) {
  if (!state.identity || state.identity.isGuest) return;
  if (!gdriveCfg?.enabled || !isCryptoKey(gdriveCfg.syncKey)) return;
  if (!getCachedDriveAccessToken()) return;

  if (gdrivePushDebounceTimer) clearTimeout(gdrivePushDebounceTimer);
  gdrivePushDebounceTimer = setTimeout(() => {
    gdrivePushDebounceTimer = null;
    pushSnapshotToGoogleDriveNow({ interactive: false }).catch(() => {});
  }, delayMs);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (!state.identity || state.identity.isGuest) return;
  if (!gdriveCfg?.enabled || !getCachedDriveAccessToken()) return;
  const now = Date.now();
  if (now - gdriveLastVisibilityPullAt < 45000) return;
  gdriveLastVisibilityPullAt = now;
  pullAndMergeFromGoogleDriveNow({ interactive: false }).catch(() => {});
});

function buildGoogleDriveSyncSection(parentEl, activeBackupJwks = null) {
  if (!state.identity || state.identity.isGuest) return;

  const sec = document.createElement("section");
  sec.className = "drawer-section";
  const serverHasCid = Boolean(String(serverInfo?.googleDriveClientId || "").trim());
  const currentCid = resolveGoogleClientId();
  const hasActiveToken = Boolean(getCachedDriveAccessToken());
  const isEnabled = Boolean(gdriveCfg?.enabled && isCryptoKey(gdriveCfg.syncKey));

  if (isEnabled) {
    sec.innerHTML = `
      <h4>Google Drive 自動同步</h4>
      <p class="field-hint">存在你硬碟的「TCQ 備份」資料夾，用你的備份密碼鎖住。TCQ 只碰得到自己建立的檔案，看不到你的其他檔案。</p>
      ${driveFolderLink()}
      <div class="kv-line"><span class="kv-key">同步狀態</span><span class="kv-val">${hasActiveToken ? "自動同步連線中" : "已啟用（點選立即同步以續約連線）"}</span></div>
      <div class="kv-line"><span class="kv-key">上次同步</span><span class="kv-val mono">${escapeHtml(formatDateTimeShort(gdriveCfg.lastSyncedAt))}</span></div>
      <div class="kv-line"><span class="kv-key">門牌私鑰雲端備份</span><span class="kv-val">${gdriveCfg.hasRemoteIdVault ? "已備份（新手機可直接雲端還原）" : "僅同步好友與對話"}</span></div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
        <button type="button" class="btn btn-primary btn-sm" data-role="gd-push">${hasActiveToken ? "立即加密同步" : "連接 Google 並立即同步"}</button>
        <button type="button" class="btn btn-sm" data-role="gd-pull">從雲端拉取合併</button>
        <button type="button" class="btn btn-sm" data-role="gd-toggle-upload-key">${gdriveCfg.hasRemoteIdVault ? "更新雲端 .tcqkey" : "補存 .tcqkey 至雲端"}</button>
      </div>

      <div class="hidden" data-role="gd-upload-key-box" style="margin-top:8px;padding:10px;border-radius:var(--radius-ctrl);border:1px solid var(--border-strong);background:var(--bg-panel);">
        <p class="field-hint" style="margin-top:0;">選擇你已下載的 <span class="mono">.tcqkey</span> 加密救援檔並輸入該檔密碼驗證無誤後，即可原封不動存入你的 Google Drive，方便日後在新手機免找檔案直接還原門牌：</p>
        <div class="gate-form">
          <input type="file" data-role="gd-keyfile" accept=".tcqkey,.json,application/json" class="input input-sm">
          <input type="password" data-role="gd-keypass" class="input input-sm" placeholder="輸入該 .tcqkey 的密碼以驗證門牌歸屬">
          <button type="button" class="btn btn-sm btn-primary" data-role="gd-upload-key-btn">驗證並存入 Google Drive</button>
        </div>
      </div>

      <div class="inline-feedback hidden" data-role="gd-fb"></div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;" data-role="gd-stop-row">
        <button type="button" class="btn btn-ghost btn-sm" data-role="gd-disable-local">停用此裝置自動同步</button>
        <button type="button" class="btn btn-danger btn-sm" data-role="gd-arm-wipe">刪除 Google Drive 雲端備份檔</button>
      </div>
      <div class="inline-feedback error hidden" data-role="gd-wipe-confirm">
        <div style="margin-bottom:8px;">確定刪除你 Google Drive 內的加密對話與門牌備份檔？此裝置本機對話不會被刪除。</div>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-danger btn-sm" data-role="gd-confirm-wipe">確認刪除雲端備份</button>
          <button type="button" class="btn btn-sm" data-role="gd-cancel-wipe">取消</button>
        </div>
      </div>
    `;

    const fb = sec.querySelector('[data-role="gd-fb"]');
    const pushBtn = sec.querySelector('[data-role="gd-push"]');
    const pullBtn = sec.querySelector('[data-role="gd-pull"]');
    const toggleKeyBoxBtn = sec.querySelector('[data-role="gd-toggle-upload-key"]');
    const uploadKeyBox = sec.querySelector('[data-role="gd-upload-key-box"]');
    const uploadKeyBtn = sec.querySelector('[data-role="gd-upload-key-btn"]');

    pushBtn.addEventListener("click", async () => {
      pushBtn.disabled = true;
      pushBtn.textContent = "加密上傳中...";
      showFeedback(fb, "");
      try {
        await pullAndMergeFromGoogleDriveNow({ interactive: true }).catch((e) => {
          if (!e?.notFound) throw e;
        });
        await pushSnapshotToGoogleDriveNow({ interactive: true });
        showToast("已加密同步至你的 Google Drive", { variant: "success" });
        openVaultDrawer();
      } catch (err) {
        showFeedback(fb, err.message || "同步失敗", "error");
        pushBtn.disabled = false;
        pushBtn.textContent = "重試同步";
      }
    });

    pullBtn.addEventListener("click", async () => {
      pullBtn.disabled = true;
      pullBtn.textContent = "下載解密中...";
      showFeedback(fb, "");
      try {
        const res = await pullAndMergeFromGoogleDriveNow({ interactive: true });
        if (!res.found) {
          showFeedback(fb, "雲端目前尚無對話備份檔，可點選「立即加密同步」建立第一份備份。", "");
        } else {
          showToast(`已從雲端合併（新增 ${res.addedContacts} 位聯絡人、${res.addedMsgs} 則訊息）`, {
            variant: "success"
          });
          openVaultDrawer();
        }
      } catch (err) {
        showFeedback(fb, err.message || "拉取雲端備份失敗", "error");
      } finally {
        pullBtn.disabled = false;
        pullBtn.textContent = "從雲端拉取合併";
      }
    });

    toggleKeyBoxBtn.addEventListener("click", () => {
      uploadKeyBox.classList.toggle("hidden");
    });

    uploadKeyBtn.addEventListener("click", async () => {
      const file = sec.querySelector('[data-role="gd-keyfile"]').files?.[0];
      const pwd = sec.querySelector('[data-role="gd-keypass"]').value;
      if (!file || !pwd) {
        showFeedback(fb, "請選擇 .tcqkey 檔案並輸入密碼驗證", "error");
        return;
      }
      uploadKeyBtn.disabled = true;
      uploadKeyBtn.textContent = "本機驗證與上傳中...";
      showFeedback(fb, "");
      try {
        const rawJson = JSON.parse(await file.text());
        const decVault = await decryptRescueVault(rawJson, pwd);
        const vUin = String(decVault?.identity?.id || "");
        const vSignPub = String(decVault?.identity?.signPub || decVault?.identity?.signPrivJwk?.x || "");
        if (vUin !== state.identity.id || vSignPub !== state.identity.signPub) {
          throw new Error("此 .tcqkey 檔案的門牌或金鑰與目前登入中的門牌不符，已拒絕上傳");
        }
        const token = await ensureDriveAccessToken({ interactive: true });
        const found = await findDriveBackup(token, state.identity.id);
        await saveDriveFile(token, state.identity.id, "vault", rawJson, found);
        Object.assign(gdriveCfg, { hasRemoteIdVault: true, visible: true, vaultMissing: false, vaultId: found.vault.id, folderId: found.folderId });
        await saveGdriveSyncConfig();
        showToast("加密門牌金鑰已存入你的 Google Drive", { variant: "success" });
        openVaultDrawer();
      } catch (err) {
        showFeedback(fb, err.message || "上傳 .tcqkey 失敗", "error");
      } finally {
        uploadKeyBtn.disabled = false;
        uploadKeyBtn.textContent = "驗證並存入 Google Drive";
      }
    });

    sec.querySelector('[data-role="gd-disable-local"]').addEventListener("click", async () => {
      if (gdrivePushDebounceTimer) clearTimeout(gdrivePushDebounceTimer);
      await dbDelete(DB_KEY_GDRIVE_PREFIX + state.identity.id);
      gdriveCfg = null;
      clearCachedDriveAccessToken();
      showToast("已停用此裝置的 Google Drive 自動同步（雲端備份檔仍保留）");
      openVaultDrawer();
    });

    const stopRow = sec.querySelector('[data-role="gd-stop-row"]');
    const wipeBox = sec.querySelector('[data-role="gd-wipe-confirm"]');
    sec.querySelector('[data-role="gd-arm-wipe"]').addEventListener("click", () => {
      stopRow.classList.add("hidden");
      wipeBox.classList.remove("hidden");
    });
    sec.querySelector('[data-role="gd-cancel-wipe"]').addEventListener("click", () => {
      wipeBox.classList.add("hidden");
      stopRow.classList.remove("hidden");
    });
    sec.querySelector('[data-role="gd-confirm-wipe"]').addEventListener("click", async () => {
      const confirmBtn = sec.querySelector('[data-role="gd-confirm-wipe"]');
      confirmBtn.disabled = true;
      confirmBtn.textContent = "刪除中...";
      try {
        const token = await ensureDriveAccessToken({ interactive: true });
        const found = await findDriveBackup(token, state.identity.id);
        await deleteDriveFile(token, found.data?.id);
        await deleteDriveFile(token, found.vault?.id);
        await deleteHiddenBackup(token, state.identity.id);
        await dbDelete(DB_KEY_GDRIVE_PREFIX + state.identity.id);
        gdriveCfg = null;
        clearCachedDriveAccessToken();
        showToast("已刪除 Google Drive 上的加密備份並停用同步", { variant: "success" });
        openVaultDrawer();
      } catch (err) {
        showFeedback(fb, err.message || "刪除雲端備份失敗", "error");
        confirmBtn.disabled = false;
        confirmBtn.textContent = "確認刪除雲端備份";
      }
    });

    parentEl.appendChild(sec);
    return;
  }

  // Not yet enabled on this device
  // Fix Audit #9: 當伺服器已提供 googleDriveClientId 時，絕不在密碼欄前預設輸出帶 Client ID 值的 text input，避免 Chrome 將其誤記為帳號並自動填入狀態短語！
  const storedCustomCid = getStoredCustomClientId();
  sec.innerHTML = `
    <h4>Google Drive 自動加密同步（選用）</h4>
    <p class="field-hint">開啟後，好友名單與對話紀錄會先在瀏覽器端以你的密碼（PBKDF2 60 萬次 + AES-256-GCM）鎖好，再直接存進你個人 Google Drive 的「TCQ 備份」資料夾。TCQ 伺服器不經手備份流量，也無法讀取你雲端硬碟裡的其他檔案。</p>
    <form class="gate-form" data-role="gd-setup-form" autocomplete="off" novalidate>
      <div class="field">
        <label class="field-label">雲端備份加密密碼（至少 ${MIN_SYNC_PASSPHRASE_LEN} 個字元；若先前已備份過請輸入原密碼）</label>
        <input type="password" name="gdPass1" class="input input-sm" minlength="8" placeholder="建議與備份檔密碼相同，方便好記" autocomplete="new-password" required>
      </div>
      <div class="field">
        <label class="field-label">再次確認雲端備份密碼</label>
        <input type="password" name="gdPass2" class="input input-sm" minlength="8" placeholder="再次輸入相同密碼" autocomplete="new-password" required>
      </div>

      ${serverHasCid ? `<button type="button" class="btn-link" data-role="gd-show-cid" style="align-self:flex-start;padding-left:0;font-size:12px;">進階：使用自訂 Google OAuth Client ID</button>` : ""}
      <div class="field ${serverHasCid && !storedCustomCid ? "hidden" : ""}" data-role="gd-cid-field">
        <label class="field-label">自訂 Google OAuth Client ID</label>
        <input type="text" name="clientId" class="input input-sm mono" value="${escapeHtml(storedCustomCid)}" placeholder="xxxx.apps.googleusercontent.com" autocomplete="off" data-lpignore="true" data-1p-ignore="true">
        <span class="field-hint">於 Google Cloud Console 建立 Web OAuth Client ID，重新導向 URI 填寫 <span class="mono">${escapeHtml(window.location.origin)}/oauth/gdrive-callback</span></span>
      </div>

      ${
        activeBackupJwks?.signPrivJwk && activeBackupJwks?.encPrivJwk
          ? `<label style="display:flex;align-items:flex-start;gap:8px;font-size:12.5px;color:var(--text-secondary);cursor:pointer;">
               <input type="checkbox" name="alsoIdVault" checked style="margin-top:3px;">
               <span>號碼鑰匙也一起存進 Google Drive（一樣用密碼鎖住）。勾了之後，換裝置才能直接用 Google Drive 登入</span>
             </label>`
          : ""
      }

      <div class="inline-feedback hidden" data-role="gd-setup-fb"></div>
      <button type="submit" class="btn btn-primary btn-sm">連接 Google Drive 並啟用自動同步</button>
    </form>
  `;

  const showCidBtn = sec.querySelector('[data-role="gd-show-cid"]');
  const cidField = sec.querySelector('[data-role="gd-cid-field"]');
  if (showCidBtn && cidField) {
    showCidBtn.addEventListener("click", () => {
      cidField.classList.toggle("hidden");
    });
  }

  const setupForm = sec.querySelector('[data-role="gd-setup-form"]');
  const setupFb = sec.querySelector('[data-role="gd-setup-fb"]');
  const setupBtn = setupForm.querySelector('button[type="submit"]');

  setupForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const rawCid = String(setupForm.elements.clientId?.value || "").trim();
    if (!serverHasCid || rawCid) {
      setStoredCustomClientId(rawCid);
    }
    const effectiveCid = resolveGoogleClientId();
    if (!effectiveCid) {
      cidField?.classList.remove("hidden");
      showFeedback(setupFb, "請先填入有效的 Google OAuth Client ID（*.apps.googleusercontent.com）", "error");
      return;
    }

    const p1 = setupForm.elements.gdPass1.value;
    const p2 = setupForm.elements.gdPass2.value;
    if (p1.length < MIN_SYNC_PASSPHRASE_LEN) {
      showFeedback(setupFb, `雲端備份密碼長度至少需 ${MIN_SYNC_PASSPHRASE_LEN} 個字元`, "error");
      return;
    }
    if (p1 !== p2) {
      showFeedback(setupFb, "兩次輸入的雲端備份密碼不一致", "error");
      return;
    }

    setupBtn.disabled = true;
    setupBtn.textContent = "正在連接 Google Drive...";
    showFeedback(setupFb, "");

    try {
      const token = await authorizeGoogleDrivePopup({ clientId: effectiveCid, prompt: "select_account" });
      setupBtn.textContent = "正在檢查既有雲端備份與本機加密...";

      const found = await findDriveBackup(token, state.identity.id);
      await copyHiddenBackup(token, state.identity.id, found);

      let syncKey = null;
      let saltB64 = "";
      let iterations = 600000;

      if (found.data) {
        // Existing encrypted snapshot found for this UIN — unlock with entered passphrase & merge first!
        const remoteEnv = await downloadDriveJson(token, found.data.id);
        const unlocked = await unlockDriveSyncSnapshotWithPassphrase(remoteEnv, p1);
        syncKey = unlocked.syncKey;
        saltB64 = unlocked.saltB64;
        iterations = unlocked.iterations;
        await mergeCloudSnapshotIntoCurrentState(unlocked.snapshot);
      } else {
        const derived = await deriveNonExtractableSyncKey(p1);
        syncKey = derived.syncKey;
        saltB64 = derived.saltB64;
        iterations = derived.iterations;
      }

      if (setupForm.elements.alsoIdVault?.checked && activeBackupJwks?.signPrivJwk && activeBackupJwks?.encPrivJwk) {
        const vaultPayload = {
          ...state,
          identity: {
            id: state.identity.id,
            isGuest: false,
            signPub: state.identity.signPub,
            encPub: state.identity.encPub,
            signPrivJwk: activeBackupJwks.signPrivJwk,
            encPrivJwk: activeBackupJwks.encPrivJwk
          }
        };
        const encryptedVault = await encryptRescueVault(vaultPayload, p1);
        await saveDriveFile(token, state.identity.id, "vault", encryptedVault, found);
      }

      gdriveCfg = {
        enabled: true,
        uin: state.identity.id,
        saltB64,
        iterations,
        syncKey,
        hasRemoteIdVault: Boolean(found.vault),
        visible: Boolean(found.vault),
        vaultId: found.vault?.id,
        folderId: found.folderId,
        lastSyncedAt: 0
      };
      await saveGdriveSyncConfig();
      await pushSnapshotToGoogleDriveNow({ found });

      showToast("已啟用 Google Drive 自動加密同步", { variant: "success" });
      openVaultDrawer();
    } catch (err) {
      showFeedback(setupFb, err.message || "連接 Google Drive 失敗", "error");
    } finally {
      setupBtn.disabled = false;
      setupBtn.textContent = "連接 Google Drive 並啟用自動同步";
    }
  });

  parentEl.appendChild(sec);
}

let driveRestoreIncludeHidden = false;

async function handleGoogleDriveRestoreSubmit(e) {
  e.preventDefault();
  const pwd = dom.gdriveRestorePass?.value || "";
  if (pwd.length < MIN_SYNC_PASSPHRASE_LEN) {
    showFeedback(
      dom.gdriveRestoreFeedback,
      "請輸入當時設的備份密碼。",
      "error"
    );
    return;
  }

  const customCidInput = String(dom.gdriveRestoreClientId?.value || "").trim();
  if (customCidInput) {
    setStoredCustomClientId(customCidInput);
  }
  const clientId = resolveGoogleClientId();
  if (!clientId) {
    dom.gdriveRestoreClientIdWrap?.classList.remove("hidden");
    showFeedback(
      dom.gdriveRestoreFeedback,
      "請先填入 Google OAuth Client ID（*.apps.googleusercontent.com）",
      "error"
    );
    return;
  }

  if (dom.btnSubmitGdriveRestore) {
    dom.btnSubmitGdriveRestore.disabled = true;
    dom.btnSubmitGdriveRestore.textContent = "正在連接 Google Drive 並讀取加密門牌...";
  }
  showFeedback(dom.gdriveRestoreFeedback, "");

  try {
    const token = await authorizeGoogleDrivePopup({
      clientId,
      prompt: "select_account",
      includeHidden: driveRestoreIncludeHidden
    });
    const idVaultFiles = await listDriveVaults(token);
    if (idVaultFiles.length === 0) {
      const tryHidden = !canReadHiddenDriveFiles();
      driveRestoreIncludeHidden = tryHidden;
      showFeedback(
        dom.gdriveRestoreFeedback,
        tryHidden
          ? "這個 Google 帳號裡找不到號碼備份。如果是 2026 年 12 月 24 日以前備份的，請再按一次，並把 Google 問的權限都勾選；不然請換個 Google 帳號，或改用下方的備份檔。"
          : "這個 Google 帳號裡沒有號碼鑰匙的備份，沒辦法直接登入。請改用下方的備份檔，登入後再到「備份與裝置」把雲端的對話抓回來。",
        "error"
      );
      return;
    }

    let matchedVault = null;
    for (const f of idVaultFiles) {
      try {
        const rawVault = await downloadDriveJson(token, f.id);
        const dec = await decryptRescueVault(rawVault, pwd);
        if (dec?.identity?.id && dec?.identity?.signPrivJwk && dec?.identity?.encPrivJwk) {
          matchedVault = dec;
          break;
        }
      } catch {
        // Password might belong to another UIN vault in the same Drive; continue checking
      }
    }

    if (!matchedVault) {
      throw new Error("備份密碼不對，請再試一次。");
    }

    await verifyAndCommitRestoredVault(matchedVault, { requireConfirmIfExisting: false });

    // Also unlock & merge the latest cloud data snapshot (`tcq-sync-<hash>.json`) if present!
    try {
      const uin = state.identity.id;
      const found = await findDriveBackup(token, uin);
      await copyHiddenBackup(token, uin, found);
      const base = { enabled: true, uin, hasRemoteIdVault: true, visible: Boolean(found.vault), vaultId: found.vault?.id, folderId: found.folderId };
      if (found.data) {
        const env = await downloadDriveJson(token, found.data.id);
        const unlocked = await unlockDriveSyncSnapshotWithPassphrase(env, pwd);
        gdriveCfg = {
          ...base,
          saltB64: unlocked.saltB64,
          iterations: unlocked.iterations,
          syncKey: unlocked.syncKey,
          lastSyncedAt: Date.now()
        };
        await saveGdriveSyncConfig();
        await mergeCloudSnapshotIntoCurrentState(unlocked.snapshot);
      } else {
        const derived = await deriveNonExtractableSyncKey(pwd);
        gdriveCfg = {
          ...base,
          saltB64: derived.saltB64,
          iterations: derived.iterations,
          syncKey: derived.syncKey,
          lastSyncedAt: 0
        };
        await saveGdriveSyncConfig();
        await pushSnapshotToGoogleDriveNow({ found });
      }
    } catch {
      // Identity restored even if data snapshot used a different passphrase
    }

    if (dom.gdriveRestorePass) dom.gdriveRestorePass.value = "";
  } catch (err) {
    showFeedback(dom.gdriveRestoreFeedback, err.message || "從 Google Drive 還原失敗", "error");
  } finally {
    if (dom.btnSubmitGdriveRestore) {
      dom.btnSubmitGdriveRestore.disabled = false;
      dom.btnSubmitGdriveRestore.textContent = "連接 Google Drive 登入";
    }
  }
}

function openVaultDrawer() {
  if (!state.identity) return;
  const shareUrl = `${window.location.origin}/${state.identity.id}`;
  const hasLegacyUnlocked = Boolean(
    !state.identity.isGuest &&
    state.identity.signPrivJwk &&
    state.identity.encPrivJwk &&
    (!isCryptoKey(state.identity.signPrivKey) || !isCryptoKey(state.identity.encPrivKey))
  );
  const activeBackup =
    ephemeralBackupJwks?.id === state.identity.id
      ? ephemeralBackupJwks
      : hasLegacyUnlocked
        ? {
            id: state.identity.id,
            signPrivJwk: state.identity.signPrivJwk,
            encPrivJwk: state.identity.encPrivJwk
          }
        : null;

  openDrawer("備份與裝置", (body) => {
    const infoSec = document.createElement("section");
    infoSec.className = "drawer-section";
    infoSec.innerHTML = `
      <h4>門牌身分摘要</h4>
      <div class="kv-line"><span class="kv-key">門牌號碼</span><span class="kv-val mono">${escapeHtml(getUinLabel(state.identity.id))}</span></div>
      <div class="kv-line"><span class="kv-key">直連網址</span><span class="kv-val mono">${escapeHtml(shareUrl)}</span></div>
      <div class="kv-line"><span class="kv-key">簽章公鑰</span><span class="kv-val mono">${escapeHtml(state.identity.signPub.slice(0, 22))}...</span></div>
      <div class="kv-line"><span class="kv-key">加密公鑰</span><span class="kv-val mono">${escapeHtml(state.identity.encPub.slice(0, 22))}...</span></div>
      <div class="kv-line"><span class="kv-key">私鑰防護</span><span class="kv-val">${isCryptoKey(state.identity.signPrivKey) ? "Non-Extractable CryptoKey（已鎖定）" : hasLegacyUnlocked ? "舊版待升級（備份後自動鎖定）" : "臨時工作階段金鑰"}</span></div>
      <div style="margin-top:6px;">
        <button type="button" class="btn btn-sm" id="drawer-copy-url">複製直連網址</button>
      </div>
    `;
    infoSec.querySelector("#drawer-copy-url").addEventListener("click", () => {
      copyToClipboard(shareUrl, "個人門牌直連網址已複製");
    });
    if (!state.identity.isGuest) {
      const devSec = document.createElement("section");
      devSec.className = "drawer-section";
      devSec.innerHTML = `
        <h4>加到手機或另一台電腦</h4>
        <p class="field-hint">手機掃 QR code、電腦貼連結，就能登入同一個號碼，不用搬檔案，之後兩台對話會同步。${
          ownDeviceCount > 1 ? `目前有 ${ownDeviceCount} 台裝置。` : ""
        }</p>
        <button type="button" class="btn btn-primary" data-role="add-device">加裝置</button>
      `;
      devSec.querySelector("button").addEventListener("click", () => {
        ephemeralBackupJwks = activeBackup;
        openAddDeviceDrawer();
      });
      body.prepend(devSec);
      buildVaultBackupSection(body, { showInstantLockOption: hasLegacyUnlocked });
      buildWebPushNotificationSection(body);
      if (gdriveCfg?.enabled || (serverInfo && !resolveGoogleClientId())) buildGoogleDriveSyncSection(body, activeBackup);

      // Re-import / Switch .tcqkey Rescue Vault with pubkey verification & 2-step confirmation
      const importSec = document.createElement("section");
      importSec.className = "drawer-section";
      importSec.innerHTML = `
        <h4>匯入或切換備份檔（.tcqkey）</h4>
        <p class="field-hint">還原前將向伺服器比對門牌公鑰，確認一致後才允許覆寫此裝置資料。</p>
        <form class="gate-form" novalidate>
          <div class="field">
            <label class="field-label">選擇 .tcqkey 救援檔</label>
            <input type="file" name="vaultFile" accept=".tcqkey,.json,application/json" class="input input-sm" required>
          </div>
          <div class="field">
            <label class="field-label">備份檔密碼</label>
            <input type="password" name="passphrase" class="input input-sm" placeholder="輸入封存時設定的密碼" autocomplete="current-password" required>
          </div>
          <div class="inline-feedback hidden" data-role="imp-fb"></div>
          <button type="submit" class="btn btn-sm">驗證並準備還原</button>
        </form>
      `;
      const impForm = importSec.querySelector("form");
      const impFb = importSec.querySelector('[data-role="imp-fb"]');
      const impBtn = importSec.querySelector('button[type="submit"]');

      impForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const file = impForm.elements.vaultFile.files?.[0];
        const pwd = impForm.elements.passphrase.value;
        if (!file || !pwd) {
          showFeedback(impFb, "請選擇救援檔並輸入密碼。", "error");
          return;
        }
        impBtn.disabled = true;
        impBtn.textContent = "解密驗證中...";
        showFeedback(impFb, "");
        try {
          const parsed = JSON.parse(await file.text());
          const decrypted = await decryptRescueVault(parsed, pwd);
          await verifyAndCommitRestoredVault(decrypted, {
            requireConfirmIfExisting: true,
            onNeedConfirm: (existingId, targetId) => {
              impFb.className = "inline-feedback error";
              impFb.innerHTML = "";
              const txt = document.createElement("div");
              txt.style.marginBottom = "8px";
              txt.textContent = `公鑰驗證通過！確定覆寫目前門牌 #${existingId} 並切換還原為 #${targetId}？`;
              const row = document.createElement("div");
              row.style.display = "flex";
              row.style.gap = "8px";
              const okBtn = document.createElement("button");
              okBtn.type = "button";
              okBtn.className = "btn btn-danger btn-sm";
              okBtn.textContent = "確認覆寫還原";
              const cancelBtn = document.createElement("button");
              cancelBtn.type = "button";
              cancelBtn.className = "btn btn-sm";
              cancelBtn.textContent = "取消";
              okBtn.addEventListener("click", async () => {
                okBtn.disabled = true;
                try {
                  await verifyAndCommitRestoredVault(decrypted, { requireConfirmIfExisting: false });
                } catch (err2) {
                  showFeedback(impFb, err2.message || "還原失敗。", "error");
                }
              });
              cancelBtn.addEventListener("click", () => showFeedback(impFb, ""));
              row.appendChild(okBtn);
              row.appendChild(cancelBtn);
              impFb.appendChild(txt);
              impFb.appendChild(row);
            }
          });
        } catch (err) {
          showFeedback(impFb, err.message || "備份檔驗證失敗。", "error");
        } finally {
          impBtn.disabled = false;
          impBtn.textContent = "驗證並準備還原";
        }
      });
      body.appendChild(importSec);

      // Archived Guests Recovery Shortcut inside Vault Drawer (R3 Medium #6)
      const archivedCount = (state.archivedGuests || []).length;
      const archSec = document.createElement("section");
      archSec.className = "drawer-section";
      archSec.innerHTML = `
        <h4>已收納訪客匣（<span class="tabular">${archivedCount}</span>）</h4>
        <p class="field-hint">當臨時訪客名單達上限（60 位）時，已讀訪客或溢位新訪客將自動收納於此，絕不直接刪除未讀客人的對話紀錄，可隨時還原。</p>
        <div>
          <button type="button" class="btn btn-sm" data-role="open-archived-guests">開啟已收納訪客匣（${archivedCount}）</button>
        </div>
      `;
      archSec.querySelector('[data-role="open-archived-guests"]').addEventListener("click", openArchivedGuestsDrawer);
      body.appendChild(archSec);

      // Local Blocklist Management (Fix #3 & #17)
      const blockSec = document.createElement("section");
      blockSec.className = "drawer-section";
      const blockedEntries = Object.entries(state.blockedUins || {});
      blockSec.innerHTML = `
        <h4>已封鎖名單管理（<span class="tabular">${blockedEntries.length}</span>）</h4>
        <p class="field-hint">封鎖名單僅存於此裝置。被封鎖門牌送來的任何封包、敲門與 P2P 連線都會在解封前直接拒收。</p>
      `;
      if (blockedEntries.length === 0) {
        const empty = document.createElement("div");
        empty.className = "inline-feedback";
        empty.textContent = "目前沒有已封鎖的門牌或訪客。";
        blockSec.appendChild(empty);
      } else {
        for (const [uin, meta] of blockedEntries) {
          const row = document.createElement("div");
          row.className = "blocked-row";
          const nick = sanitizeNick(meta?.nick || "") || getUinLabel(uin);
          row.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:2px;min-width:0;">
              <span style="font-weight:600;">${escapeHtml(nick)}</span>
              <span class="field-hint mono">${escapeHtml(getUinLabel(uin))}</span>
            </div>
            <button type="button" class="btn btn-sm">解除封鎖</button>
          `;
          row.querySelector("button").addEventListener("click", async () => {
            delete state.blockedUins[uin];
            sendToOwnDevices({ op: "unblock", peer: uin });
            unblockedInThisTab.add(uin);
            removedInThisTab.delete(uin);
            await persistState();
            showToast(`已解除封鎖 ${getUinLabel(uin)}`, { variant: "success" });
            openVaultDrawer();
          });
          blockSec.appendChild(row);
        }
      }
      body.appendChild(blockSec);
    }

    // Inline 2-step sign out / wipe local data without blocking dialogs
    const dangerSec = document.createElement("section");
    dangerSec.className = "drawer-section";
    dangerSec.innerHTML = `
      <h4>裝置資料管理</h4>
      <p class="field-hint">登出將清除此瀏覽器內的金鑰與本機對話紀錄。請務必先確認你已妥善保存備份檔（.tcqkey），否則門牌將無法找回。</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;" data-role="step1">
        <button type="button" class="btn btn-danger btn-sm" data-role="arm-logout">登出並清除此裝置資料</button>
      </div>
      <div class="inline-feedback error hidden" data-role="step2">
        <div style="margin-bottom:8px;">確定已保存備份檔（.tcqkey）？清除後無法復原。</div>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-danger btn-sm" data-role="confirm-logout">確認清除並返回首頁</button>
          <button type="button" class="btn btn-sm" data-role="cancel-logout">取消</button>
        </div>
      </div>
    `;

    const step1 = dangerSec.querySelector('[data-role="step1"]');
    const step2 = dangerSec.querySelector('[data-role="step2"]');
    dangerSec.querySelector('[data-role="arm-logout"]').addEventListener("click", () => {
      step1.classList.add("hidden");
      step2.classList.remove("hidden");
    });
    dangerSec.querySelector('[data-role="cancel-logout"]').addEventListener("click", () => {
      step2.classList.add("hidden");
      step1.classList.remove("hidden");
    });
    dangerSec.querySelector('[data-role="confirm-logout"]').addEventListener("click", async () => {
      disconnectWebSocket();
      closeAllP2P();
      const prevLogoutUin = state.identity?.id || "";
      if (gdrivePushDebounceTimer) {
        clearTimeout(gdrivePushDebounceTimer);
        gdrivePushDebounceTimer = null;
      }
      gdriveCfg = null;
      clearCachedDriveAccessToken();
      if (prevLogoutUin) {
        await dbDelete(DB_KEY_GDRIVE_PREFIX + prevLogoutUin);
      }
      await dbDelete(DB_KEY_CITIZEN);
      citizenSavedNoted = false;
      try {
        localStorage.removeItem(LS_CITIZEN_MARKER);
      } catch {
        // Ignore
      }
      if (syncChannel) {
        syncChannel.postMessage({ type: "state-updated", tabId: TAB_ID, ts: Date.now() });
      }
      try {
        sessionStorage.removeItem(SS_GUEST_KEY);
      } catch {
        // Ignore
      }
      state = createEmptyState();
      presenceMap.clear();
      unreadMap.clear();
      composerDrafts.clear();
      removedInThisTab.clear();
      unblockedInThisTab.clear();
      archivedGuestMutatedUins.clear();
      closeDrawer();
      if (window.location.pathname !== "/") {
        window.history.replaceState({}, "", "/");
      }
      showGateView();
      showToast("已清除本機裝置資料");
    });

    body.append(infoSec, dangerSec);
  }, { keepBackupJwks: Boolean(activeBackup) });
}

function openArchivedGuestsDrawer() {
  if (!state.identity || state.identity.isGuest) return;

  openDrawer(`已收納訪客匣（${(state.archivedGuests || []).length}）`, (body) => {
    const sec = document.createElement("section");
    sec.className = "drawer-section";
    const list = state.archivedGuests || [];
    sec.innerHTML = `
      <h4>可復原之收納訪客對話（<span class="tabular">${list.length}</span> / ${MAX_ARCHIVED_GUESTS}）</h4>
      <p class="field-hint">每位被收納的訪客皆保留最近 30 則文字訊息。點選「還原至名單」即可將對方移回左側臨時分層並繼續對話。</p>
    `;

    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "inline-feedback";
      empty.textContent = "目前沒有已收納的訪客對話。";
      sec.appendChild(empty);
    } else {
      for (const entry of list) {
        const contact = entry?.contact;
        if (!contact?.uin) continue;
        const msgs = Array.isArray(entry.messages) ? entry.messages : [];
        const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
        const preview = lastMsg?.text
          ? String(lastMsg.text).slice(0, 64)
          : "（無文字訊息摘要）";

        const row = document.createElement("div");
        row.className = "blocked-row";
        row.style.flexDirection = "column";
        row.style.alignItems = "stretch";
        row.innerHTML = `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <div style="display:flex;align-items:center;gap:6px;min-width:0;">
              <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(getDisplayNick(contact))}</strong>
              <span class="uin-code">${escapeHtml(contact.uin)}</span>
            </div>
            <span class="field-hint mono">${escapeHtml(formatTime(entry.archivedAt))}</span>
          </div>
          <div class="field-hint" style="margin:4px 0 8px;word-break:break-word;">${escapeHtml(preview)}</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm btn-primary" data-act="restore">還原至名單</button>
            <button type="button" class="btn btn-sm btn-ghost" data-act="delete">永久刪除</button>
          </div>
        `;

        row.querySelector('[data-act="restore"]').addEventListener("click", async () => {
          const uin = contact.uin;
          removedInThisTab.delete(uin);
          archivedGuestMutatedUins.add(uin);
          state.archivedGuests = (state.archivedGuests || []).filter((a) => a?.contact?.uin !== uin);
          state.contacts[uin] = { ...contact, tier: "other", isGuest: true, unread: 0 };
          state.chats[uin] = [...(state.chats[uin] || []), ...msgs];
          await persistState();
          renderRoster();
          closeDrawer();
          selectPeerChat(uin);
          showToast(`已將 ${getDisplayNick(contact)}（${uin}）還原至聯絡人名單`, { variant: "success" });
        });

        row.querySelector('[data-act="delete"]').addEventListener("click", async () => {
          const uin = contact.uin;
          archivedGuestMutatedUins.add(uin);
          state.archivedGuests = (state.archivedGuests || []).filter((a) => a?.contact?.uin !== uin);
          await persistState();
          renderRoster();
          openArchivedGuestsDrawer();
          showToast(`已永久刪除收納訪客 ${uin}`);
        });

        sec.appendChild(row);
      }
    }

    body.appendChild(sec);
  });
}

function openPostRegisterDrawer(uin) {
  countEvent("sign_up");
  openDrawer(`領到了 · #${uin}`, (body) => {
    const lead = document.createElement("section");
    lead.className = "backup-lead";
    lead.innerHTML = `<p><strong>#${escapeHtml(uin)}</strong> 是你的了。最後一步，備份起來，換手機時才拿得回來。</p>`;
    body.appendChild(lead);
    buildBackupForm(body, { onDone: () => lead.remove() });
  }, { keepBackupJwks: true, guardBackup: true });
}

function openInvitesDrawer() {
  if (!state.identity || state.identity.isGuest) return;

  openDrawer("邀請碼錢包", (body) => {
    const listSec = document.createElement("section");
    listSec.className = "drawer-section";
    const invites = state.invites || [];
    const unusedCount = getUnusedInvites().length;

    listSec.innerHTML = `
      <h4>可用邀請碼（<span class="tabular">${unusedCount}</span> / <span class="tabular">${invites.length}</span>）</h4>
      <p class="field-hint">伺服器不記錄邀請碼由誰簽發或由誰兌換，也不在雲端保存你的通訊錄。你也可以在對話視窗內直接點選「贈送邀請碼」送給臨時訪客。</p>
    `;

    if (invites.length === 0) {
      const empty = document.createElement("div");
      empty.className = "inline-feedback";
      empty.textContent = "目前錢包內尚無邀請碼。";
      listSec.appendChild(empty);
    } else {
      for (const inv of invites) {
        const row = document.createElement("div");
        const isUsed = Boolean(inv.used || inv.giftedTo);
        row.className = `invite-wallet-row${isUsed ? " used" : ""}`;
        const statusText = inv.giftedTo ? `已贈送給 ${getUinLabel(inv.giftedTo)}` : inv.used ? "已標記使用" : "可使用";

        row.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:2px;">
            <span class="mono" style="font-weight:600;">${escapeHtml(inv.code)}</span>
            <span class="field-hint">${escapeHtml(statusText)}</span>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-sm" data-act="copy">複製</button>
            ${!isUsed ? `<button type="button" class="btn btn-sm btn-ghost" data-act="mark">標記已用</button>` : ""}
          </div>
        `;
        row.querySelector('[data-act="copy"]').addEventListener("click", () => {
          copyToClipboard(inv.code, "邀請碼已複製");
        });
        const markBtn = row.querySelector('[data-act="mark"]');
        if (markBtn) {
          markBtn.addEventListener("click", async () => {
            inv.used = true;
            await persistState();
            renderInviteCount();
            openInvitesDrawer();
          });
        }
        listSec.appendChild(row);
      }
    }
    body.appendChild(listSec);

    // Mature 7-Day Invite Claim Panel (POST /api/claim-invites — R3 High #3)
    const claimSec = document.createElement("section");
    claimSec.className = "drawer-section";
    claimSec.innerHTML = `
      <h4>專屬邀請碼領取（滿 7 天可領 3 張）</h4>
      <p class="field-hint">為防範自動化腳本刷號，新門牌註冊滿 7 天且具跨日上線紀錄後，可於此處一鍵領取 3 張專屬邀請碼。</p>
      <div class="inline-feedback hidden" data-role="claim-fb"></div>
      <div>
        <button type="button" class="btn btn-primary btn-sm" data-role="btn-claim-invites">簽章申請領取 3 張邀請碼</button>
      </div>
    `;
    const claimFb = claimSec.querySelector('[data-role="claim-fb"]');
    const claimBtn = claimSec.querySelector('[data-role="btn-claim-invites"]');

    claimBtn.addEventListener("click", async () => {
      claimBtn.disabled = true;
      claimBtn.textContent = "簽章申請中...";
      showFeedback(claimFb, "");
      try {
        const ts = Date.now();
        const sig = await signText(`claim-invites:${state.identity.id}:${ts}`, getSigningKey(state.identity));
        const res = await apiFetch("/api/claim-invites", {
          method: "POST",
          body: { uin: state.identity.id, ts, sig }
        });
        const claimed = (res.invites || []).map((code) => ({
          code,
          used: false,
          giftedTo: null,
          createdAt: Date.now()
        }));
        state.invites = [...claimed, ...(state.invites || [])];
        await persistState();
        renderInviteCount();
        showToast(`已成功領取 ${claimed.length} 張專屬邀請碼`, { variant: "success" });
        openInvitesDrawer();
      } catch (err) {
        showFeedback(claimFb, err.message || "目前尚未符合領取資格。", "error");
        claimBtn.disabled = false;
        claimBtn.textContent = "簽章申請領取 3 張邀請碼";
      }
    });
    body.appendChild(claimSec);

    // Strictly Founder #404 ONLY admin panels (Fix #6 — legacy #10001 excluded)
    if (state.identity.id === "404") {
      // 1. Site-wide Invite-Only Toggle
      const adminSec = document.createElement("section");
      adminSec.className = "drawer-section";
      adminSec.innerHTML = `
        <h4>全站入籍模式控制（#404 管理權限）</h4>
        <div class="admin-mode-card">
          <div class="kv-line">
            <span class="kv-key">目前模式</span>
            <span class="kv-val" data-role="admin-mode-label">正在讀取伺服器設定...</span>
          </div>
          <div class="inline-feedback hidden" data-role="admin-fb"></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm btn-primary" data-role="admin-toggle-btn" disabled>讀取中...</button>
          </div>
        </div>
      `;
      const modeLabel = adminSec.querySelector('[data-role="admin-mode-label"]');
      const adminFb = adminSec.querySelector('[data-role="admin-fb"]');
      const toggleBtn = adminSec.querySelector('[data-role="admin-toggle-btn"]');
      let currentRequireInvite = Boolean(serverInfo?.requireInvite);

      const syncAdminToggleUi = (reqInv) => {
        currentRequireInvite = Boolean(reqInv);
        modeLabel.textContent = currentRequireInvite
          ? "強制邀請碼制（新用戶須持有效邀請碼）"
          : "開放自由領號（PoW 防護）";
        toggleBtn.textContent = currentRequireInvite
          ? "切換為開放自由領號（PoW 防護）"
          : "切換為強制邀請碼制";
        toggleBtn.disabled = false;
      };

      apiFetch("/api/info")
        .then((info) => {
          serverInfo = info;
          syncAdminToggleUi(info.requireInvite);
        })
        .catch(() => {
          syncAdminToggleUi(currentRequireInvite);
        });

      toggleBtn.addEventListener("click", async () => {
        const nextVal = !currentRequireInvite;
        toggleBtn.disabled = true;
        toggleBtn.textContent = "簽章更新中...";
        showFeedback(adminFb, "");
        try {
          const ts = Date.now();
          const sigPayload = `admin-settings:404:${nextVal ? 1 : 0}:${ts}`;
          const sig = await signText(sigPayload, getSigningKey(state.identity));
          const res = await apiFetch("/api/admin/settings", {
            method: "POST",
            body: { uin: "404", requireInvite: nextVal, ts, sig }
          });
          if (serverInfo) serverInfo.requireInvite = Boolean(res.requireInvite);
          syncAdminToggleUi(res.requireInvite);
          showFeedback(
            adminFb,
            res.requireInvite ? "已切換為強制邀請碼制。" : "已切換為開放自由領號（PoW 防護）。",
            "success"
          );
          showToast(
            res.requireInvite ? "全站已切換為強制邀請碼制" : "全站已切換為開放自由領號",
            { variant: "success" }
          );
        } catch (err) {
          showFeedback(adminFb, err.message || "更新全站設定失敗。", "error");
          syncAdminToggleUi(currentRequireInvite);
        }
      });

      body.appendChild(adminSec);

      // 2. Founder #404 Reserved UIN Invite Minting
      const mintSec = document.createElement("section");
      mintSec.className = "drawer-section";
      mintSec.innerHTML = `
        <h4>創始門牌 #404 簽發保留號邀請碼</h4>
        <p class="field-hint">可指定 0–99 保留號段門牌（例如 7、88），產生專屬保留邀請碼送給指定對象。</p>
        <form class="gate-form" novalidate>
          <div style="display:grid;grid-template-columns:100px 1fr;gap:8px;">
            <div class="field">
              <label class="field-label">數量</label>
              <input type="number" name="count" class="input input-sm mono" min="1" max="20" value="3">
            </div>
            <div class="field">
              <label class="field-label">保留門牌（選填）</label>
              <input type="text" name="reservedUin" class="input input-sm mono" placeholder="留空為一般號">
            </div>
          </div>
          <div class="inline-feedback hidden" data-role="mint-fb"></div>
          <button type="submit" class="btn btn-primary btn-sm">簽發新邀請碼</button>
        </form>
      `;

      const form = mintSec.querySelector("form");
      const fb = mintSec.querySelector('[data-role="mint-fb"]');
      const btn = mintSec.querySelector('button[type="submit"]');

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const count = Math.max(1, Math.min(20, Number(form.elements.count.value) || 3));
        const reservedUin = form.elements.reservedUin.value.trim() || null;

        btn.disabled = true;
        btn.textContent = "簽章簽發中...";
        showFeedback(fb, "");

        try {
          const ts = Date.now();
          const sigText = `mint:404:${count}:${reservedUin || ""}:${ts}`;
          const sig = await signText(sigText, getSigningKey(state.identity));
          const res = await apiFetch("/api/mint-invites", {
            method: "POST",
            body: { uin: "404", count, reservedUin, ts, sig }
          });

          const created = (res.invites || []).map((code) => ({
            code,
            used: false,
            giftedTo: null,
            createdAt: Date.now()
          }));
          state.invites = [...created, ...(state.invites || [])];
          await persistState();
          renderInviteCount();
          showToast(`已簽發 ${created.length} 組新邀請碼`, { variant: "success" });
          openInvitesDrawer();
        } catch (err) {
          showFeedback(fb, err.message || "簽發失敗。", "error");
          btn.disabled = false;
          btn.textContent = "簽發新邀請碼";
        }
      });

      body.appendChild(mintSec);
    }
  });
}

function openGiftInviteDrawer() {
  if (!activePeerUin || !state.contacts[activePeerUin] || state.identity?.isGuest) return;
  const targetPeer = activePeerUin;
  const peer = state.contacts[targetPeer];
  const unused = getUnusedInvites();

  openDrawer(`贈送邀請碼給 ${getDisplayNick(peer)}`, (body) => {
    const sec = document.createElement("section");
    sec.className = "drawer-section";

    const optionsHtml = unused
      .map((inv) => `<option value="${escapeHtml(inv.code)}">${escapeHtml(inv.code)}</option>`)
      .join("");

    sec.innerHTML = `
      <p class="field-hint">邀請碼將以密封加密卡片傳送至對話中。若對方為臨時訪客，可於卡片上點選一鍵升級為正式 3 位數（100–999）公民門牌並完整保留聊天紀錄。</p>
      <form class="gate-form" novalidate>
        ${unused.length > 0 ? `
          <div class="field">
            <label class="field-label">從邀請碼錢包選擇</label>
            <select name="walletCode" class="select select-sm mono">${optionsHtml}</select>
          </div>
        ` : `
          <div class="inline-feedback">錢包目前沒有未使用的邀請碼，你仍可手動貼上一組邀請碼。</div>
        `}
        <div class="field">
          <label class="field-label">或手動輸入邀請碼</label>
          <input type="text" name="customCode" class="input input-sm mono" placeholder="TCQ-XXXX-YYYY">
        </div>
        <div class="field">
          <label class="field-label">附言</label>
          <input type="text" name="note" class="input input-sm" value="送你一張正式公民門牌邀請碼，歡迎常駐 TCQ。">
        </div>
        <div class="inline-feedback hidden" data-role="gift-fb"></div>
        <button type="submit" class="btn btn-primary">密封傳送邀請碼卡片</button>
      </form>
    `;

    const form = sec.querySelector("form");
    const fb = sec.querySelector('[data-role="gift-fb"]');

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const custom = form.elements.customCode.value.trim();
      const selected = form.elements.walletCode ? form.elements.walletCode.value : "";
      const code = custom || selected;
      const note = form.elements.note.value.trim() || "送你一張正式公民門牌邀請碼。";

      if (!code) {
        showFeedback(fb, "請選擇或輸入一組邀請碼。", "error");
        return;
      }

      try {
        const packetId = randomId(10);
        const { ts, via } = await sendSealedPacket(targetPeer, {
          kind: "invite-gift",
          body: { inviteCode: code, note },
          id: packetId,
          ephemeral: false
        });

        if (via === "relay") {
          pendingRelayReqs.set(packetId, { peerUin: targetPeer, msgId: packetId });
        }

        const match = (state.invites || []).find((i) => i.code === code);
        if (match) {
          match.giftedTo = targetPeer;
        }

        appendOrUpdateMessage(targetPeer, {
          id: packetId,
          dir: "out",
          kind: "invite-gift",
          inviteCode: code,
          note,
          ts,
          via,
          delivery: via === "p2p" ? "p2p" : "sending"
        });

        await persistState();
        renderInviteCount();
        closeDrawer();
        playNoteTick();
        showToast("已將邀請碼卡片密封送出", { variant: "success" });
      } catch (err) {
        showFeedback(fb, err.message || "傳送邀請碼失敗。", "error");
      }
    });

    body.appendChild(sec);
  });
}

function openGuestUpgradeDrawer(prefillInvite = "") {
  if (!state.identity?.isGuest) return;
  openDrawer("領號碼，保留對話", (body) => {
    const sec = document.createElement("section");
    sec.className = "drawer-section";
    sec.innerHTML = `
      <p class="field-hint" data-role="up-lead">挑一個 100 到 999 的號碼，就有自己的網址、好友名單和 24 小時離線留言。剛才的對話會留著。領到後請馬上設密碼、下載備份檔，換手機時要靠它登入。</p>
      <form class="gate-form" novalidate>
        <div class="field">
          <label class="field-label">自選門牌號碼（限定 100–999，0–99 為保留號段）</label>
          <div style="display:grid;grid-template-columns:1fr auto;gap:8px;">
            <input type="text" name="desiredUin" class="input mono" inputmode="numeric" maxlength="3" placeholder="100 至 999" required>
            <button type="button" class="btn" data-role="up-random">隨機換號</button>
          </div>
          <span class="field-hint" data-role="up-hint">正在為你隨機挑選未使用的 3 位數門牌...</span>
        </div>
        <div class="field">
          <label class="field-label" data-role="up-invite-label">邀請碼（選填，可留空）</label>
          <input type="text" name="code" class="input mono" placeholder="免填即可升級" value="${escapeHtml(prefillInvite)}">
        </div>
        <div class="turnstile-slot hidden" data-role="up-turnstile"></div>
        <div class="inline-feedback hidden" data-role="up-fb"></div>
        <button type="submit" class="btn btn-primary">領取正式門牌並保留對話</button>
      </form>
    `;

    const form = sec.querySelector("form");
    const uinInput = form.elements.desiredUin;
    const randBtn = sec.querySelector('[data-role="up-random"]');
    const hintEl = sec.querySelector('[data-role="up-hint"]');
    const inviteLbl = sec.querySelector('[data-role="up-invite-label"]');
    const tsBox = sec.querySelector('[data-role="up-turnstile"]');
    const fb = sec.querySelector('[data-role="up-fb"]');
    const btn = sec.querySelector('button[type="submit"]');
    let upTurnstileToken = "";
    let upTurnstileWidgetId = null;

    apiFetch("/api/info")
      .then(async (info) => {
        serverInfo = info;
        if (info.requireInvite) {
          inviteLbl.textContent = "邀請碼（必填，目前採邀請制入籍）";
          form.elements.code.placeholder = "請輸入有效邀請碼";
        }
        if (info.turnstileSiteKey) {
          upTurnstileWidgetId = await mountTurnstileWidget(tsBox, info.turnstileSiteKey, (t) => {
            upTurnstileToken = t;
          });
        }
      })
      .catch(() => {});

    suggestRandomUinToField(uinInput, hintEl);
    randBtn.addEventListener("click", () => suggestRandomUinToField(uinInput, hintEl));

    let checkTimer = null;
    uinInput.addEventListener("input", () => {
      clearTimeout(checkTimer);
      checkTimer = setTimeout(() => checkCandidateUinInline(uinInput.value, hintEl), 220);
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      btn.disabled = true;
      btn.textContent = "正在取得安全挑戰...";
      const ok = await upgradeGuestWithInvite(
        form.elements.code.value,
        fb,
        uinInput.value,
        upTurnstileToken,
        btn
      );
      if (!ok) {
        if (upTurnstileWidgetId !== null && window.turnstile?.reset) {
          try {
            window.turnstile.reset(upTurnstileWidgetId);
          } catch {
            // Ignore
          }
          upTurnstileToken = "";
        }
        btn.disabled = false;
        btn.textContent = "領取正式門牌並保留對話";
      }
    });

    body.appendChild(sec);
  });
}

/* ==========================================================================
   Contact Removal & Local Blocklist (Inline Two-Click Confirmation)
   ========================================================================== */

function resetRemoveConfirm() {
  removeConfirmArmedFor = null;
  clearTimeout(removeConfirmTimer);
  dom.btnRemoveContact.textContent = "移除";
  dom.btnRemoveContact.classList.remove("btn-danger");
  dom.btnRemoveContact.classList.add("btn-ghost");
}

function resetBlockConfirm() {
  blockConfirmArmedFor = null;
  clearTimeout(blockConfirmTimer);
  if (!dom.btnBlockContact) return;
  dom.btnBlockContact.textContent = "封鎖";
  dom.btnBlockContact.classList.remove("btn-danger");
  dom.btnBlockContact.classList.add("btn-ghost");
}

async function handleBlockContactClick() {
  if (!activePeerUin || !state.contacts[activePeerUin] || state.identity?.isGuest) return;

  if (blockConfirmArmedFor !== activePeerUin) {
    resetRemoveConfirm();
    blockConfirmArmedFor = activePeerUin;
    dom.btnBlockContact.textContent = "確認封鎖？";
    dom.btnBlockContact.classList.remove("btn-ghost");
    dom.btnBlockContact.classList.add("btn-danger");
    clearTimeout(blockConfirmTimer);
    blockConfirmTimer = setTimeout(resetBlockConfirm, 4000);
    return;
  }

  const target = activePeerUin;
  const peer = state.contacts[target];
  if (!state.blockedUins) state.blockedUins = {};
  state.blockedUins[target] = {
    uin: target,
    nick: getDisplayNick(peer),
    blockedAt: Date.now()
  };

  closePeerP2P(target);
  delete state.contacts[target];
  removedInThisTab.add(target);
  unblockedInThisTab.delete(target);
  unreadMap.delete(target);
  presenceMap.delete(target);
  composerDrafts.delete(target);
  clearPeerTyping(target);
  activePeerUin = null;
  mobileStageOpen = false;
  resetBlockConfirm();

  await persistState();
  sendToOwnDevices({ op: "block", peer: target, nick: state.blockedUins[target].nick });
  sendWatchList();
  renderRoster();
  switchNav("chat");
  showToast(`已封鎖 ${getUinLabel(target)}，未來所有封包將自動拒收`, { variant: "error" });
}

async function handleRemoveContactClick() {
  if (!activePeerUin || !state.contacts[activePeerUin]) return;

  if (removeConfirmArmedFor !== activePeerUin) {
    resetBlockConfirm();
    removeConfirmArmedFor = activePeerUin;
    dom.btnRemoveContact.textContent = "確認移除？";
    dom.btnRemoveContact.classList.remove("btn-ghost");
    dom.btnRemoveContact.classList.add("btn-danger");
    clearTimeout(removeConfirmTimer);
    removeConfirmTimer = setTimeout(resetRemoveConfirm, 4000);
    return;
  }

  const target = activePeerUin;
  delete state.contacts[target];
  removedInThisTab.add(target);
  unreadMap.delete(target);
  composerDrafts.delete(target);
  closePeerP2P(target);
  activePeerUin = null;
  mobileStageOpen = false;
  resetRemoveConfirm();

  await persistState();
  sendWatchList();
  renderRoster();
  switchNav("chat");
  showToast(`已從本機名單移除 ${getUinLabel(target)}`);
}

/* ==========================================================================
   Global Event Bindings
   ========================================================================== */

function bindGlobalEvents() {
  // Theme & Audio
  dom.themeSelect.addEventListener("change", (e) => applyTheme(e.target.value));
  if (dom.btnThemeCustomizer) {
    dom.btnThemeCustomizer.addEventListener("click", openThemeCustomizerDrawer);
  }
  if (dom.wsPill) {
    dom.wsPill.addEventListener("click", () => {
      if (!wsConnected && state.identity) {
        dom.wsPill.style.cursor = "";
        wsReconnectAttempt = 0;
        connectWebSocket();
      }
    });
  }
  dom.btnAudioToggle.addEventListener("click", () => {
    toggleMuted();
    updateAudioButton();
    if (!isMuted()) playNoteTick();
  });

  // Brand Home Link
  dom.brandHomeLink.addEventListener("click", (e) => {
    e.preventDefault();
    if (state.identity) {
      openHome();
    } else {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  });

  // Manual WS Reconnect on status pill click
  dom.wsPill.addEventListener("click", () => {
    if (!wsAuthed && state.identity) {
      disconnectWebSocket();
      connectWebSocket();
      showToast("正在重新連線至中繼伺服器...");
    }
  });

  // Top Navigation
  for (const btn of dom.primaryNav.querySelectorAll(".nav-tab")) {
    btn.addEventListener("click", () => switchNav(btn.dataset.nav));
  }

  dom.btnVaultTop.addEventListener("click", openVaultDrawer);
  dom.btnRosterVault.addEventListener("click", openVaultDrawer);
  dom.btnEmptyBackup.addEventListener("click", openVaultDrawer);

  dom.btnInvitesTop.addEventListener("click", openInvitesDrawer);
  dom.btnRosterInvites.addEventListener("click", openInvitesDrawer);

  dom.btnChannelMore.addEventListener("click", () => loadChannelFeed({ older: true }));
  dom.btnEmptyOpenPlaza.addEventListener("click", () => switchNav("plaza"));

  // Guest Banner
  dom.btnGuestUpgrade.addEventListener("click", () => openGuestUpgradeDrawer());
  dom.btnGuestExit.addEventListener("click", () => {
    window.history.pushState({}, "", "/");
    state = createEmptyState();
    showGateView();
  });

  for (const btn of document.querySelectorAll("[data-back-to-chat]")) {
    btn.addEventListener("click", () => {
      if (window.history.state?.tcqHome) window.history.back();
      else closeHome();
    });
  }
  window.addEventListener("popstate", () => {
    if (homePeek && !window.location.hash && !window.history.state?.tcqHome) closeHome();
  });

  // 領號／登入面板與首頁互動
  window.addEventListener("hashchange", () => {
    if (GATE_PANEL_TABS[window.location.hash] && !dom.gatePanel.classList.contains("open")) gatePanelPushed = true;
    syncGatePanelFromHash();
  });
  dom.btnGatePanelClose.addEventListener("click", closeGatePanel);
  dom.gatePanelBackdrop.addEventListener("click", closeGatePanel);
  dom.btnToggleLinkField.addEventListener("click", () => {
    const open = dom.linkField.classList.contains("hidden");
    setLinkFieldOpen(open);
    if (open) dom.linkRestoreInput.focus();
  });
  const inApp = isInAppBrowser();
  dom.inAppNotice.classList.toggle("hidden", !inApp);
  const inLine = /\bLine\//i.test(navigator.userAgent);
  const viaChrome = inApp && !inLine && /Android/i.test(navigator.userAgent);
  dom.btnInAppOpen.classList.toggle("hidden", !inLine && !viaChrome);
  if (viaChrome) dom.btnInAppOpen.textContent = "用 Chrome 開啟";
  dom.btnInAppOpen.addEventListener("click", () => {
    if (!viaChrome) {
      window.location.href = `${window.location.origin}/${utmQuery ? `${utmQuery}&` : "?"}openExternalBrowser=1${window.location.hash}`;
      return;
    }
    window.location.href = `intent://${window.location.host}/${utmQuery}${window.location.hash}#Intent;scheme=https;package=com.android.chrome;end`;
    // 有些 App 會擋下跳轉，而且不會告訴我們
    setTimeout(() => {
      if (document.visibilityState === "visible") showToast("沒跳過去的話，請按「複製網址」，到 Chrome 貼上");
    }, 2000);
  });
  dom.btnInAppCopy.addEventListener("click", () =>
    copyToClipboard(`${window.location.origin}/${utmQuery}${window.location.hash}`, "網址已複製，請到 Safari 或 Chrome 貼上")
  );
  dom.iosTabNotice.classList.toggle("hidden", inApp || !isIosBrowserTab());
  setLoginDevice(window.matchMedia("(hover: hover) and (pointer: fine)").matches ? "computer" : "phone");
  for (const btn of dom.gatePanel.querySelectorAll("[data-login-device]")) {
    btn.addEventListener("click", () => setLoginDevice(btn.dataset.loginDevice));
  }
  for (const btn of document.querySelectorAll("[data-gate-tab], [data-gate-go]")) {
    btn.addEventListener("click", () => switchGatePanelTab(btn.dataset.gateTab || btn.dataset.gateGo));
  }

  if (dom.btnHeroGo) {
    dom.btnHeroGo.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const takenUin = dom.btnHeroGo.dataset.takenUin;
      if (takenUin) {
        e.preventDefault();
        window.history.pushState({}, "", `/${takenUin}`);
        enterInstantGuestMode(takenUin);
      }
    });
  }

  if (dom.btnHeroReroll) {
    dom.btnHeroReroll.addEventListener("click", async () => {
      await suggestRandomUinToField(dom.regUin, dom.regUinHint);
      if (dom.heroUin) {
        dom.heroUin.focus();
        dom.heroUin.select();
      }
    });
  }

  if (dom.btnHeroChat100) {
    dom.btnHeroChat100.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      window.history.pushState({}, "", "/100");
      enterInstantGuestMode("100");
    });
  }

  if (dom.btnToggleInviteField && dom.regInviteFold) {
    dom.btnToggleInviteField.addEventListener("click", () => {
      const nextHidden = !dom.regInviteFold.classList.contains("hidden");
      dom.regInviteFold.classList.toggle("hidden", nextHidden);
      dom.btnToggleInviteField.setAttribute("aria-expanded", String(!nextHidden));
      if (!nextHidden) dom.regInvite?.focus();
    });
  }

  for (const chip of document.querySelectorAll("[data-footer-theme]")) {
    chip.addEventListener("click", () => {
      applyTheme(chip.dataset.footerTheme);
    });
  }

  if (dom.btnFooterPrivacy) {
    dom.btnFooterPrivacy.addEventListener("click", () => openPrivacyPolicyDrawer());
  }
  if (dom.btnFooterTerms) {
    dom.btnFooterTerms.addEventListener("click", () => openTermsDisclaimerDrawer());
  }

  if (dom.btnRandomUin) {
    dom.btnRandomUin.addEventListener("click", () => {
      suggestRandomUinToField(dom.regUin, dom.regUinHint);
    });
  }

  let sharedUinTimer = null;
  const bindTwoWayUinInput = (el) => {
    if (!el) return;
    el.addEventListener("input", () => {
      const clean = el.value.replace(/\D/g, "").slice(0, 3);
      el.value = clean;
      syncClaimDoorplatePreview(clean);
      clearTimeout(sharedUinTimer);
      sharedUinTimer = setTimeout(() => {
        checkHeroAndFormUin(clean);
      }, 200);
    });
  };
  bindTwoWayUinInput(dom.heroUin);
  bindTwoWayUinInput(dom.regUin);
  if (dom.heroUin) {
    dom.heroUin.addEventListener("focus", () => dom.heroUin.select());
  }

  dom.btnRunBootstrap.addEventListener("click", handleBootstrap);
  dom.formRegister.addEventListener("submit", handleRegisterSubmit);
  dom.formRestore.addEventListener("submit", handleRestoreSubmit);
  dom.formLinkRestore?.addEventListener("submit", (e) => {
    e.preventDefault();
    const hostPub = parseLinkText(dom.linkRestoreInput.value);
    showFeedback(dom.linkRestoreFeedback, hostPub ? "" : "這不是有效的登入連結，請在原本的裝置重新複製。", "error");
    if (hostPub) openJoinDeviceDrawer(hostPub);
  });
  if (dom.formGdriveRestore) {
    dom.formGdriveRestore.addEventListener("submit", handleGoogleDriveRestoreSubmit);
  }

  // Self Card Controls
  dom.btnCopyMyLink.addEventListener("click", () => {
    if (!state.identity) return;
    const url = `${window.location.origin}/${state.identity.id}`;
    copyToClipboard(url, `已複製門牌直連網址 ${url}`);
  });

  const saveNick = async () => {
    const nick = dom.selfNickInput.value.trim();
    state.profile.nick = nick || getUinLabel(state.identity?.id);
    if (!state.presence.plazaNick) {
      state.presence.plazaNick = state.profile.nick;
    }
    await persistState();
    showToast("本機暱稱已更新", { variant: "success" });
  };
  dom.btnSaveNick.addEventListener("click", saveNick);
  dom.selfNickInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveNick();
    }
  });

  dom.selfStatusSelect.addEventListener("change", async () => {
    const next = dom.selfStatusSelect.value;
    state.presence.status = next;
    if (next !== "chat") {
      state.presence.plazaVisible = false;
    }
    if (next === "invisible") {
      closeAllP2P();
    }
    await persistState();
    renderSelfCard();
    if (activePeerUin) renderChatHeader();
    sendPresenceUpdate();
  });

  let statusTextTimer = null;
  dom.selfStatusText.addEventListener("input", () => {
    state.presence.statusText = dom.selfStatusText.value.trim();
    clearTimeout(statusTextTimer);
    statusTextTimer = setTimeout(async () => {
      await persistState();
      sendPresenceUpdate();
    }, 550);
  });

  // Add Contact
  dom.formAddContact.addEventListener("submit", async (e) => {
    e.preventDefault();
    const ok = await openOrAddContactByUin(dom.addUinInput.value, dom.addTierSelect.value);
    if (ok) {
      dom.addUinInput.value = "";
    }
  });

  // Chat Header Controls
  dom.btnMobileBack.addEventListener("click", () => {
    mobileStageOpen = false;
    dom.workspace.classList.remove("mobile-stage-open");
  });

  dom.chatTransportBadge.addEventListener("click", () => {
    if (!activePeerUin) return;
    if (!isTrustedForP2P(activePeerUin)) {
      showToast("為保護你的真實 IP 位址，WebRTC P2P 直連僅開放給「摯友」與「工作」分層（且非隱身狀態）。");
      return;
    }
    if (isPeerOnline(activePeerUin)) {
      maybeInitiateP2P(activePeerUin);
      showToast("已嘗試建立 WebRTC P2P 直連通道");
    }
  });

  dom.btnLiveTypingToggle.addEventListener("click", () => {
    if (!activePeerUin) return;
    const next = !liveTypingEnabled.get(activePeerUin);
    liveTypingEnabled.set(activePeerUin, next);
    if (!next) {
      sendLiveTypingSignal(activePeerUin, "", false);
    }
    renderChatHeader();
  });

  dom.chatTierSelect.addEventListener("change", async () => {
    if (!activePeerUin || !state.contacts[activePeerUin]) return;
    const targetPeer = activePeerUin;
    const peer = state.contacts[targetPeer];
    const prevTier = peer.tier || "other";
    const nextTier = dom.chatTierSelect.value;
    peer.tier = nextTier;
    if (!isTrustedForP2P(targetPeer)) {
      closePeerP2P(targetPeer);
    }
    await persistState();
    renderRoster();
    renderChatHeader();
    if (nextTier === "close" && state.presence.status === "invisible") {
      broadcastVipPresenceToCloseFriends(targetPeer);
    }
    if (nextTier === "work" && peer.isBot && !state.identity?.isGuest) {
      queueOrSendContactHello(targetPeer);
      renderWorkspaceChannelBar();
    }
    // When promoting a stranger from "other" to trusted "close"/"work" while not invisible, proactively sync nickname
    if (
      prevTier === "other" &&
      (nextTier === "close" || nextTier === "work") &&
      !state.identity?.isGuest &&
      state.presence.status !== "invisible" &&
      !peer.isBot &&
      !peer.isGuest
    ) {
      sendSealedPacket(targetPeer, {
        kind: "contact-ack",
        body: {
          nick: sanitizeNick(state.profile.nick) || `公民 ${state.identity.id}`,
          statusText: state.presence.statusText || ""
        },
        ephemeral: false
      }).catch(() => {});
    }
    showToast(`已調整至「${TIER_LABELS[nextTier]}」分層`);
  });

  dom.btnGroupInfo.addEventListener("click", () => openGroupDrawer(activePeerUin));
  dom.btnGiftInvite.addEventListener("click", openGiftInviteDrawer);
  if (dom.btnBlockContact) {
    dom.btnBlockContact.addEventListener("click", handleBlockContactClick);
  }
  dom.btnRemoveContact.addEventListener("click", handleRemoveContactClick);

  // Composer Controls (Keep input intact on send failure — Fix #16)
  bindVoiceControls();
  dom.btnAttachFile.addEventListener("click", () => dom.fileAttachInput.click());
  dom.fileAttachInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    dom.fileAttachInput.value = "";
    if (file) {
      await sendFileMessage(file);
    }
  });

  dom.composerInput.addEventListener("keydown", async (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      const val = dom.composerInput.value;
      const ok = await sendChatMessage(val, "note");
      if (ok && dom.composerInput.value === val) {
        dom.composerInput.value = "";
        autoResizeTextarea();
      }
    }
  });

  dom.composerInput.addEventListener("input", () => {
    autoResizeTextarea();
    if (activePeerUin) {
      composerDrafts.set(activePeerUin, dom.composerInput.value);
    }
    if (!activePeerUin || burnNext || !liveTypingEnabled.get(activePeerUin)) return;
    const text = dom.composerInput.value;
    const now = Date.now();
    if (now - lastTypingSentAt > 260) {
      lastTypingSentAt = now;
      sendLiveTypingSignal(activePeerUin, text, text.length > 0);
    }
    clearTimeout(typingStopTimer);
    typingStopTimer = setTimeout(() => {
      if (activePeerUin && !burnNext && liveTypingEnabled.get(activePeerUin)) {
        const cur = dom.composerInput.value;
        sendLiveTypingSignal(activePeerUin, cur, cur.length > 0);
      }
    }, 350);
  });

  dom.btnBurn.addEventListener("click", () => {
    setBurnMode(!burnNext);
    if (dom.btnVoiceMode.getAttribute("aria-pressed") !== "true") dom.composerInput.focus();
  });
  setInterval(tickBurns, 1000);

  dom.btnSendNote.addEventListener("click", async () => {
    const val = dom.composerInput.value;
    const ok = await sendChatMessage(val, "note");
    if (ok && dom.composerInput.value === val) {
      dom.composerInput.value = "";
      autoResizeTextarea();
    }
  });

  dom.btnSendKnock.addEventListener("click", async () => {
    const val = dom.composerInput.value;
    const ok = await sendChatMessage(val, "knock");
    if (ok && dom.composerInput.value === val) {
      dom.composerInput.value = "";
      autoResizeTextarea();
    }
  });

  // Plaza Controls
  dom.btnRefreshPlaza.addEventListener("click", refreshPlazaView);

  dom.btnPlazaAntennaToggle.addEventListener("click", async () => {
    const currentlyOn = Boolean(state.presence.plazaVisible && state.presence.status === "chat");
    if (currentlyOn) {
      state.presence.plazaVisible = false;
      state.presence.status = "online";
    } else {
      state.presence.plazaVisible = true;
      state.presence.status = "chat";
      state.presence.plazaNick = dom.plazaNickInput.value.trim() || state.profile.nick || getUinLabel(state.identity.id);
      state.presence.plazaTags = parseTags(dom.plazaTagsInput.value);
    }
    await persistState();
    renderSelfCard();
    sendPresenceUpdate();
    showToast(state.presence.plazaVisible ? "想聊天天線已開啟，已顯示於開拓廣場" : "想聊天天線已關閉");
    setTimeout(refreshPlazaView, 350);
  });

  dom.btnSaveAntenna.addEventListener("click", async () => {
    state.presence.plazaNick = dom.plazaNickInput.value.trim() || state.profile.nick || getUinLabel(state.identity.id);
    state.presence.plazaTags = parseTags(dom.plazaTagsInput.value);
    await persistState();
    sendPresenceUpdate();
    showToast("廣場天線資料已更新", { variant: "success" });
    if (state.presence.plazaVisible) {
      setTimeout(refreshPlazaView, 350);
    }
  });

  dom.btnPublishProfile.addEventListener("click", () => handlePublishProfile(false));
  dom.btnClearProfile.addEventListener("click", () => handlePublishProfile(true));

  // Drawer Close
  dom.btnDrawerClose.addEventListener("click", requestCloseDrawer);
  dom.drawerBackdrop.addEventListener("click", requestCloseDrawer);
  dom.btnBackupNow.addEventListener("click", openVaultDrawer);
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (dom.drawerPanel.classList.contains("open")) requestCloseDrawer();
    else if (dom.gatePanel.classList.contains("open")) closeGatePanel();
  });

  // Auto-reconcile any deferred pending key rotation when browser regains network connectivity
  window.addEventListener("online", async () => {
    if (state.identity && !state.identity.isGuest && state.identity.pendingRotation) {
      const recon = await reconcilePendingKeyRotation();
      if (recon === "committed") {
        disconnectWebSocket();
        connectWebSocket();
      }
    }
  });
}

function autoResizeTextarea() {
  const el = dom.composerInput;
  el.style.height = "auto";
  el.style.height = `${Math.min(136, Math.max(40, el.scrollHeight))}px`;
}

/* ==========================================================================
   Start Application
   ========================================================================== */

boot().catch((err) => {
  showGateView(`初始化失敗：${err?.message || "未知錯誤"}`);
});
