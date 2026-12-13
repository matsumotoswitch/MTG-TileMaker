/**
 * ============================================================================
 * MTG-TileMaker メインロジック
 * ============================================================================
 */

// ----------------------------------------------------------------------------
// 1. 定数とDOM要素
// ----------------------------------------------------------------------------
// Scryfall APIへの過度なアクセスを防ぐため、リクエスト間にランダムな遅延(100-150ms)を設ける
const getRandomDelay = () => Math.floor(Math.random() * 51) + 100;
// セッション単位のキャッシュバスティング用タイムスタンプ
const SESSION_TS = Date.now();
// ページネーションの安全上限（無限ループ防止）
const MAX_PAGES = 20;
// 検索結果の表示上限
const MAX_SEARCH_RESULTS = 300;
// APIリクエストのタイムアウト(ms)
const API_TIMEOUT_MS = 10000;
// 画像読み込みのタイムアウト(ms)
const IMAGE_LOAD_TIMEOUT_MS = 15000;
// レート制限(429)の最大リトライ回数
const MAX_RATE_LIMIT_RETRIES = 3;
// 一時エラー（ネットワーク・タイムアウト・5xx）の最大リトライ回数
const MAX_API_RETRIES = 2;
// カード画像の既定アスペクト比（高さ / 幅）
const DEFAULT_CARD_RATIO = 680 / 488;
// 出力Canvasのサイズ上限
const MAX_CANVAS_DIMENSION = 16384;
const MAX_CANVAS_AREA = 100000000;
// Undo/Redo履歴の最大保持件数
const MAX_HISTORY = 50;
// メタデータ文字列の最大長
const META_MAX_LENGTH = 200;
// 配置状態の自動保存設定
const AUTOSAVE_KEY = "mtgTileMaker.autosave.v1";
const AUTOSAVE_VERSION = 1;
const AUTOSAVE_DEBOUNCE_MS = 300;

const ui = {
  results: document.getElementById("results"),
  dropArea: document.getElementById("dropArea"),
  searchInput: document.getElementById("searchInput"),
  searchBtn: document.getElementById("searchBtn"),
  generateBtn: document.getElementById("generateBtn"),
  copyImageBtn: document.getElementById("copyImageBtn"),
  outputFormat: document.getElementById("outputFormat"),
  outputBackground: document.getElementById("outputBackground"),
  infoBtn: document.getElementById("infoBtn"),
  infoModal: document.getElementById("infoModal"),
  appVersion: document.getElementById("appVersion"),
  closeModalBtn: document.getElementById("closeModalBtn"),
  uploadBtn: document.getElementById("uploadBtn"),
  fileInput: document.getElementById("fileInput"),
  undoBtn: document.getElementById("undoBtn"),
  redoBtn: document.getElementById("redoBtn"),
  clearBtn: document.getElementById("clearBtn"),
  sizeInfo: document.getElementById("sizeInfo"),
  copyListBtn: document.getElementById("copyListBtn"),
  settings: {
    columns: document.getElementById("columns"),
    cardWidth: document.getElementById("cardWidth"),
    gap: document.getElementById("gap"),
    totalWidth: document.getElementById("totalWidth"),
    align: document.getElementById("align"),
  }
};

// ----------------------------------------------------------------------------
// 2. 状態管理
// ----------------------------------------------------------------------------
// ドロップされたカードのリスト。回転状態・サイズ比もここで管理する
let droppedCards = []; // Array<{ url: string, rotation: number, w: number, h: number, ratio: number }>
// 配置操作のUndo/Redo履歴（スナップショット配列と現在位置）
let history = [[]];
let historyIndex = 0;
// 自動保存デバウンス用タイマーID
let autosaveTimerId = null;
// 検索リクエストの世代管理（古い検索結果の上書き防止）
let searchGeneration = 0;
let isSearching = false;
// 他言語版遅延取得用のIntersectionObserver
let langObserver = null;
const langObserverTasks = new WeakMap();

// ----------------------------------------------------------------------------
// 3. ユーティリティ関数
// ----------------------------------------------------------------------------

/**
 * Google Analytics (GA4) へカスタムイベントを安全に送信する
 * @param {string} eventName
 * @param {Object} [params={}]
 */
function trackEvent(eventName, params = {}) {
  try {
    if (typeof window.gtag === "function") {
      window.gtag("event", eventName, params);
    }
  } catch (err) {
    console.debug("Analytics event failed:", err);
  }
}


/**
 * 数値入力を整数としてパースし、指定範囲にクランプする
 * @param {string|number} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInt(value, fallback, min, max) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * 検索クエリに日本語が含まれているか判定し、Scryfallのlangパラメータを決定する
 * @param {string} query
 * @returns {'ja' | 'en'}
 */
function detectLang(query) {
  // ひらがな、カタカナ、漢字が含まれているかを判定
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9faf]/.test(query) ? "ja" : "en";
}

/**
 * 比較用に文字列を正規化（小文字化、半角・全角コロンの統一、余分な空白の除去）
 * @param {string|null} str
 * @returns {string}
 */
function normalizeForCompare(str) {
  return (str || "").toLowerCase().replace(/[:：]/g, ":").trim();
}

/**
 * image_uris オブジェクトから高解像度URLと表示用サムネイルURLを取り出す
 * @param {Object|null|undefined} uris
 * @returns {{ fullUrl: string, thumbUrl: string } | null}
 */
function imageUrlsFromUris(uris) {
  if (!uris) return null;
  const fullUrl = uris.png || uris.normal || uris.small || "";
  const thumbUrl = uris.normal || uris.small || uris.png || "";
  if (!fullUrl && !thumbUrl) return null;
  return {
    fullUrl: fullUrl || thumbUrl,
    thumbUrl: thumbUrl || fullUrl
  };
}

/**
 * 両面カードから検索クエリに一致する面を優先度順で抽出する
 * @param {Object} card
 * @param {string|null} query
 * @returns {Array<Object>}
 */
function getMatchedFaces(card, query) {
  if (!query || !card.card_faces || card.card_faces.length <= 1) return [];
  const normQ = normalizeForCompare(query);
  if (!normQ) return [];

  const matchedFaces = card.card_faces.filter(face => {
    const n = normalizeForCompare(face.name);
    const pn = normalizeForCompare(face.printed_name);
    return (n && n.includes(normQ)) || (pn && pn.includes(normQ));
  });

  if (matchedFaces.length > 1) {
    // 完全一致 > 前方一致 > 部分一致 の順で優先度を決定
    const getScore = (f) => {
      const n = normalizeForCompare(f.name);
      const pn = normalizeForCompare(f.printed_name);
      if (n === normQ || pn === normQ) return 0; // 完全一致
      if (n.startsWith(normQ) || pn.startsWith(normQ)) return 1; // 前方一致
      return 2; // 部分一致
    };
    matchedFaces.sort((a, b) => getScore(a) - getScore(b));
  }

  return matchedFaces;
}

/**
 * カードオブジェクトから画像URL（高解像度・サムネイル）を取得
 * 両面カードの場合、検索クエリに一致する面を優先して返すロジックを含む
 * @param {Object} card Scryfall APIから返却されたカードオブジェクト
 * @param {string|null} query 検索クエリ
 * @returns {{ fullUrl: string, thumbUrl: string } | null}
 */
function getCardImageUrls(card, query = null) {
  const matchedFaces = getMatchedFaces(card, query);
  if (matchedFaces.length > 0) {
    const urls = imageUrlsFromUris(matchedFaces[0].image_uris);
    if (urls) return urls;
  }

  // 通常カードまたはフォールバック
  if (card.image_uris) {
    const urls = imageUrlsFromUris(card.image_uris);
    if (urls) return urls;
  } else if (card.card_faces && card.card_faces[0] && card.card_faces[0].image_uris) {
    const urls = imageUrlsFromUris(card.card_faces[0].image_uris);
    if (urls) return urls;
  }
  return null;
}

/**
 * 画像をロードし、Canvasで操作可能にするためにCORS設定を行う（タイムアウト付き）
 * @param {string} url
 * @param {number} [timeoutMs=IMAGE_LOAD_TIMEOUT_MS]
 * @returns {Promise<HTMLImageElement>}
 */
function loadImage(url, timeoutMs = IMAGE_LOAD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let settled = false;

    const timerId = setTimeout(() => {
      if (settled) return;
      settled = true;
      img.onload = null;
      img.onerror = null;
      img.src = "";
      reject(new Error(`画像の読み込みがタイムアウトしました: ${url}`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timerId);
      img.onload = null;
      img.onerror = null;
    };

    img.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(img);
    };

    img.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`画像の読み込みに失敗: ${url}`));
    };

    if (url.startsWith("data:")) {
      img.src = url;
    } else {
      img.crossOrigin = "anonymous";
      // ブラウザキャッシュがCORSヘッダーを含まない場合があるため、セッション単位のタイムスタンプでキャッシュを回避
      img.src = url + (url.includes("?") ? "&" : "?") + "t=" + SESSION_TS;
    }
  });
}

/**
 * Retry-After ヘッダをミリ秒に変換し、1〜10秒にクランプする
 * @param {string|null} headerValue
 * @returns {number|null}
 */
function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.min(10000, Math.max(1000, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(10000, Math.max(1000, dateMs - Date.now()));
  }
  return null;
}

// ----------------------------------------------------------------------------
// 4. API処理（キューシステム）
// ----------------------------------------------------------------------------
// APIリクエストを直列化して実行するためのキュー
const apiQueue = [];
let isApiProcessing = false;
let activeApiRequest = null;
// 他言語版カード一覧のPromiseキャッシュ（重複フェッチ防止）
const printsCache = new Map();

/**
 * 進行中の低優先度APIキューを全て破棄する（新しい検索が開始された時など）
 */
function clearApiQueue() {
  while (apiQueue.length > 0) {
    const item = apiQueue.shift();
    item.reject(new Error("Canceled by new search"));
  }
  if (activeApiRequest) {
    activeApiRequest.canceled = true;
    activeApiRequest.controller.abort();
  }
}

/**
 * Scryfall APIへのリクエストをキューに追加して実行
 * @param {string} url
 * @param {boolean} [priority=false] 最優先で実行するかどうか
 * @returns {Promise<Object>}
 */
function fetchScryfall(url, priority = false) {
  return new Promise((resolve, reject) => {
    const item = { url, resolve, reject, retries: 0, rateLimitRetries: 0 };
    if (priority) {
      apiQueue.unshift(item);
    } else {
      apiQueue.push(item);
    }
    processApiQueue();
  });
}

/**
 * キューに積まれたリクエストを1つずつ処理し、完了ごとに遅延を入れる
 */
async function processApiQueue() {
  if (isApiProcessing) return;
  isApiProcessing = true;

  try {
    while (apiQueue.length > 0) {
      const item = apiQueue.shift();
      const { url, resolve, reject } = item;
      const controller = new AbortController();
      const reqState = { controller, canceled: false, timedOut: false };
      activeApiRequest = reqState;
      const timeoutId = setTimeout(() => {
        reqState.timedOut = true;
        controller.abort();
      }, API_TIMEOUT_MS);

      try {
        const res = await fetch(url, { signal: controller.signal });
        // レート制限(429)の場合は上限まで指数バックオフまたはRetry-Afterでリトライ
        if (res.status === 429) {
          if (item.rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
            const retryAfterMs = parseRetryAfterMs(res.headers.get("Retry-After"));
            const waitMs = retryAfterMs ?? (1200 * Math.pow(2, item.rateLimitRetries));
            item.rateLimitRetries++;
            apiQueue.unshift(item);
            clearTimeout(timeoutId);
            activeApiRequest = null;
            await new Promise(r => setTimeout(r, waitMs));
            continue;
          }
          const rateErr = new Error("API Error: 429 (Rate limit exceeded)");
          rateErr.retryable = false;
          throw rateErr;
        }
        // 404 (Not Found) の場合は検索結果0件として正常に空データを返す
        if (res.status === 404) {
          resolve({ data: [], has_more: false });
          continue;
        }
        if (res.status >= 500) {
          const serverErr = new Error(`API Error: ${res.status}`);
          serverErr.retryable = true;
          throw serverErr;
        }
        if (!res.ok) {
          // 429・404以外の4xx（クエリ構文エラー等）はリトライせず即エラー
          const clientErr = new Error(`API Error: ${res.status}`);
          clientErr.retryable = false;
          throw clientErr;
        }
        const data = await res.json();
        resolve(data);
      } catch (e) {
        if (reqState.canceled) {
          reject(new Error("Canceled by new search"));
          continue;
        }
        const isRetryable = reqState.timedOut || e.retryable === true || (e.retryable !== false && !(e instanceof SyntaxError));
        // ネットワークエラー・タイムアウト・5xxのみ最大2回リトライ
        if (isRetryable && item.retries < MAX_API_RETRIES) {
          item.retries++;
          apiQueue.unshift(item);
          clearTimeout(timeoutId);
          activeApiRequest = null;
          await new Promise(r => setTimeout(r, 800));
          continue;
        }
        reject(reqState.timedOut ? new Error("API Request Timeout") : e);
      } finally {
        clearTimeout(timeoutId);
        if (activeApiRequest === reqState) {
          activeApiRequest = null;
        }
      }
      await new Promise(r => setTimeout(r, getRandomDelay()));
    }
  } finally {
    isApiProcessing = false;
  }
}

// 検索入力欄でEnterキーが押されたら検索を実行
ui.searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") ui.searchBtn.click();
});

/**
 * 他言語版遅延取得用のIntersectionObserverをリセットして再作成する
 * @param {number} generation
 */
function resetLangObserver(generation) {
  if (langObserver) {
    langObserver.disconnect();
    langObserver = null;
  }
  if (typeof window.IntersectionObserver !== "function") return;

  langObserver = new IntersectionObserver((entries, observer) => {
    if (generation !== searchGeneration) {
      observer.disconnect();
      return;
    }
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      const el = entry.target;
      observer.unobserve(el);
      const task = langObserverTasks.get(el);
      if (task) {
        langObserverTasks.delete(el);
        setupLanguageButtons(el, task.card, task.target, generation);
      }
    });
  }, {
    root: ui.results,
    rootMargin: "200px"
  });
}

/**
 * Scryfallクエリを実行し、最大MAX_PAGESまたはMAX_SEARCH_RESULTSまでページネーションを辿って取得する
 * 古い検索世代になった場合は null を返す
 * @param {string} q
 * @param {() => boolean} [isCurrent]
 * @returns {Promise<{ cards: Array<Object>, truncated: boolean } | null>}
 */
async function fetchCardsByQuery(q, isCurrent = () => true, order = "name", dir = "") {
  let url = `https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=${order}${dir ? `&dir=${dir}` : ""}`;
  const cards = [];
  let pageCount = 0;
  let truncated = false;

  while (url && pageCount < MAX_PAGES) {
    if (!isCurrent()) return null;
    const data = await fetchScryfall(url, true);
    if (!isCurrent()) return null;
    if (!data || !Array.isArray(data.data)) break;

    for (const card of data.data) {
      if (cards.length >= MAX_SEARCH_RESULTS) {
        truncated = true;
        break;
      }
      cards.push(card);
    }

    if (truncated) break;

    if (data.has_more && data.next_page) {
      if (cards.length >= MAX_SEARCH_RESULTS) {
        truncated = true;
        break;
      }
      url = data.next_page;
    } else {
      url = null;
    }
    pageCount++;
  }

  if (url && pageCount >= MAX_PAGES) {
    truncated = true;
  }

  return { cards, truncated };
}

/**
 * カードが指定名（正規化済み）と完全一致するか判定する（印刷名・英語名・各面の名前）
 * @param {Object} card
 * @param {string} normCompare normalizeForCompare 済みの名前
 * @returns {boolean}
 */
function cardMatchesExactName(card, normCompare) {
  const pn = normalizeForCompare(card.printed_name);
  const n = normalizeForCompare(card.name);
  if (pn === normCompare || n === normCompare) return true;
  if (card.card_faces) {
    return card.card_faces.some(f => {
      const fpn = normalizeForCompare(f.printed_name);
      const fn = normalizeForCompare(f.name);
      return fpn === normCompare || fn === normCompare;
    });
  }
  return false;
}

/**
 * 完全一致検索（!"..." 構文→記号名向けフレーズ検索→クライアント側完全一致判定）の共通処理
 * @param {string} normalized クォート除去・コロン正規化済みのカード名
 * @param {string} lang "ja" | "en"
 * @param {() => boolean} [isCurrent]
 * @param {string} [order]
 * @param {string} [dir]
 * @returns {Promise<{ cards: Array<Object>, truncated: boolean } | null>}
 */
async function fetchExactCards(normalized, lang, isCurrent = () => true, order = "name", dir = "") {
  // 1. 完全一致構文 !"..." で検索（スペースや記号を含むカード名に対応）
  const res = await fetchCardsByQuery(`!"${normalized}" lang:${lang}`, isCurrent, order, dir);
  if (!res) return null;
  if (res.cards.length > 0) return res;

  // 2. 0件の場合（「召喚：アニマ」などコロン等の記号を含みScryfallの完全一致インデックスが効かない場合）、
  // フレーズ検索で候補を取得し、クライアント側で完全一致判定を行う
  const candRes = await fetchCardsByQuery(`"${normalized}" lang:${lang}`, isCurrent, order, dir);
  if (!candRes) return null;
  const normCompare = normalizeForCompare(normalized);
  const cards = candRes.cards.filter(card => cardMatchesExactName(card, normCompare));
  return { cards, truncated: cards.length > 0 && candRes.truncated };
}

// 検索ボタンクリック時の処理
ui.searchBtn.addEventListener("click", async () => {
  const query = ui.searchInput.value.trim();
  const match = document.querySelector('input[name="match"]:checked').value;

  // 空欄検索は進行中の検索キャンセルとして扱い、「検索中...」表示だけ消す
  if (!query) {
    if (isSearching) {
      searchGeneration++;
      isSearching = false;
      clearApiQueue();
    }
    ui.results.querySelectorAll(".search-message.loading").forEach(el => el.remove());
    return;
  }

  const currentGen = ++searchGeneration;
  const isCurrent = () => currentGen === searchGeneration;
  isSearching = true;

  // 新しい検索を行うため、前の検索の未処理リクエストと監視を破棄
  clearApiQueue();
  if (langObserver) {
    langObserver.disconnect();
    langObserver = null;
  }

  const lang = detectLang(query);
  trackEvent("search", {
    search_term: query,
    match_type: match,
    detected_lang: lang
  });

  // 記号や構文エラーを防ぐためクォートを除去し、言語に応じたコロンを正規化
  let normalized = query.replace(/"/g, '').trim();
  if (lang === "ja") {
    normalized = normalized.replace(/:/g, '：'); // 日本語公式カード名は全角コロン
  } else {
    normalized = normalized.replace(/：/g, ':'); // 英語カード名は半角コロン
  }

  ui.results.innerHTML = "<p class='search-message loading'>検索中...</p>";

  try {
    let allCards = [];
    let truncated = false;

    if (match === "exact") {
      const res = await fetchExactCards(normalized, lang, isCurrent);
      if (!res || !isCurrent()) return;
      allCards = res.cards;
      truncated = res.truncated;
    } else {
      // 部分一致:
      // 1. コロンや記号がScryfallの構文エラーにならないようダブルクォーテーションで囲んでフレーズ検索
      const res = await fetchCardsByQuery(`"${normalized}" lang:${lang}`, isCurrent);
      if (!res || !isCurrent()) return;
      allCards = res.cards;
      truncated = res.truncated;

      // 2. 0件かつスペース区切りが含まれる場合、各単語のAND検索にフォールバック
      if (allCards.length === 0 && /\s+/.test(normalized)) {
        const words = normalized.split(/\s+/).filter(Boolean);
        if (words.length > 1) {
          const wordsQ = words.map(w => `"${w}"`).join(' ') + ` lang:${lang}`;
          const wordsRes = await fetchCardsByQuery(wordsQ, isCurrent);
          if (!wordsRes || !isCurrent()) return;
          allCards = wordsRes.cards;
          truncated = wordsRes.truncated;
        }
      }
    }

    if (!isCurrent()) return;

    ui.results.innerHTML = "";

    if (allCards.length === 0) {
      trackEvent("search_no_results", { search_term: query });
      ui.results.innerHTML = "<p class='search-message empty'>該当するカードが見つかりませんでした。</p>";
      return;
    }

    resetLangObserver(currentGen);

    allCards.forEach(card => {
      addCardResult(card, normalized, currentGen);
    });

    if (truncated) {
      const note = document.createElement("p");
      note.className = "search-message truncated";
      note.textContent = `結果が多いため、最初の${MAX_SEARCH_RESULTS}件まで表示しています。検索語を絞り込んでください。`;
      ui.results.appendChild(note);
    }
  } catch (e) {
    if (!isCurrent() || e.message === "Canceled by new search") return;
    console.error("Search failed:", e);
    ui.results.innerHTML = "<p class='search-message error'>検索エラーが発生しました</p>";
  } finally {
    if (isCurrent()) {
      isSearching = false;
    }
  }
});

/**
 * 検索結果のカード（と対象の面）から配置用メタデータを作成する
 * @param {Object} card Scryfallのカードオブジェクト
 * @param {Object|null} face 両面カードの対象面（通常カードは null）
 * @param {number} faceIndex 面番号（通常カードは -1）
 * @returns {Object}
 */
function buildCardMeta(card, face, faceIndex) {
  const src = face || card;
  return {
    source: "scryfall",
    name: src.printed_name || src.name || card.printed_name || card.name || "",
    englishName: src.name || card.name || "",
    set: card.set || "",
    setName: card.set_name || "",
    collectorNumber: card.collector_number || "",
    lang: card.lang || "",
    faceIndex: faceIndex,
    scryfallId: card.id || "",
    oracleId: card.oracle_id || (face && face.oracle_id) || "",
    scryfallUri: card.scryfall_uri || ""
  };
}

/**
 * ローカル画像用のメタデータを作成する
 * @param {string} [name]
 * @returns {Object}
 */
function buildLocalMeta(name = "") {
  return {
    source: "local",
    name: name,
    englishName: "",
    set: "",
    setName: "",
    collectorNumber: "",
    lang: "",
    faceIndex: -1,
    scryfallId: "",
    oracleId: "",
    scryfallUri: ""
  };
}

/**
 * 外部入力のメタデータを検証・正規化する（文字列は200文字で切り詰め、不正時は空メタデータ）
 * @param {*} meta
 * @returns {Object}
 */
function sanitizeMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return buildLocalMeta("");
  }
  const str = (v) => (typeof v === "string" ? v.slice(0, META_MAX_LENGTH) : "");
  return {
    source: meta.source === "scryfall" ? "scryfall" : "local",
    name: str(meta.name),
    englishName: str(meta.englishName),
    set: str(meta.set),
    setName: str(meta.setName),
    collectorNumber: str(meta.collectorNumber),
    lang: str(meta.lang),
    faceIndex: Number.isInteger(meta.faceIndex) ? meta.faceIndex : -1,
    scryfallId: str(meta.scryfallId),
    oracleId: str(meta.oracleId),
    scryfallUri: str(meta.scryfallUri)
  };
}

/**
 * メタデータから表示用文字列を作る（例: 稲妻 (M10) 146 [ja]）。名前が空なら空文字
 * @param {Object|null|undefined} meta
 * @returns {string}
 */
function formatCardLabel(meta) {
  if (!meta || typeof meta.name !== "string" || !meta.name) return "";
  if (meta.source !== "scryfall") return meta.name;
  let label = meta.name;
  if (meta.set) label += ` (${meta.set.toUpperCase()})`;
  if (meta.collectorNumber) label += ` ${meta.collectorNumber}`;
  if (meta.lang) label += ` [${meta.lang}]`;
  return label;
}

// 検索結果のカード要素を作成し、DOMに追加する
function addCardResult(card, query = null, generation = searchGeneration) {
  const targets = [];

  // 両面カードの場合、クエリにヒットした面を個別に抽出してリスト化
  const matchedFaces = getMatchedFaces(card, query);
  if (matchedFaces.length > 0) {
    matchedFaces.forEach(face => {
      const urls = imageUrlsFromUris(face.image_uris);
      if (urls) {
        targets.push({
          fullUrl: urls.fullUrl,
          thumbUrl: urls.thumbUrl,
          displayName: face.printed_name || face.name,
          faceIndex: card.card_faces.indexOf(face),
          meta: buildCardMeta(card, face, card.card_faces.indexOf(face))
        });
      }
    });
  }

  // 通常カード、または特定の面マッチがない場合のフォールバック
  if (targets.length === 0) {
    const urls = getCardImageUrls(card, query);
    if (urls) {
      targets.push({
        fullUrl: urls.fullUrl,
        thumbUrl: urls.thumbUrl,
        displayName: card.printed_name || card.name,
        faceIndex: -1,
        meta: buildCardMeta(card, null, -1)
      });
    }
  }

  targets.forEach(target => {
    const el = createSearchResultCard(target, card);
    ui.results.appendChild(el);
    if (langObserver) {
      langObserverTasks.set(el, { card, target });
      langObserver.observe(el);
    } else {
      setupLanguageButtons(el, card, target, generation);
    }
  });
}

// 検索結果カードのDOM要素を作成
function createSearchResultCard(target, card) {
  const engName = card.name.split(" // ")[0];
  const gathererUrl = `https://gatherer.wizards.com/Pages/Search/Default.aspx?name=+[%22${encodeURIComponent(engName)}%22]`;

  const template = document.getElementById("search-result-template");
  const clone = template.content.cloneNode(true);
  const el = clone.querySelector(".card-item");
  el.draggable = false;

  const img = el.querySelector(".card-img");
  img.loading = "lazy";
  img.decoding = "async";
  img.alt = target.displayName;

  el.querySelector(".gatherer-link").href = gathererUrl;
  el.querySelector(".scryfall-link").href = card.scryfall_uri;

  const nameEl = el.querySelector(".name");
  nameEl.title = target.displayName;
  nameEl.textContent = target.displayName;

  el.querySelector(".set-name").textContent = card.set_name;

  // コピーボタンのイベント設定
  const copyBtn = el.querySelector(".copy-btn");
  copyBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      console.warn("クリップボードAPIが利用できません。");
      return;
    }
    navigator.clipboard.writeText(target.displayName).then(() => {
      // ツールチップ要素を作成して表示
      const tooltip = document.createElement('div');
      tooltip.textContent = 'カード名をコピーしました';
      tooltip.className = 'copy-tooltip';

      // 初期位置は画面外に設定してサイズを計測できるようにする
      tooltip.style.left = '-9999px';
      tooltip.style.top = '-9999px';
      document.body.appendChild(tooltip);

      // ツールチップのサイズを取得し、画面外にはみ出さないように位置を計算・調整する
      const tooltipRect = tooltip.getBoundingClientRect();
      const viewportWidth = window.innerWidth;

      // カーソル位置を基準に中央配置
      let left = e.clientX - tooltipRect.width / 2;
      let top = e.clientY - tooltipRect.height - 10; // カーソルの10px上に表示

      // 左右の画面端からはみ出さないように調整
      if (left < 10) left = 10;
      if (left + tooltipRect.width > viewportWidth - 10) {
        left = viewportWidth - tooltipRect.width - 10;
      }
      // 上の画面端からはみ出さないように調整
      if (top < 10) top = 10;

      tooltip.style.left = left + 'px';
      tooltip.style.top = top + 'px';

      // 時間差でフェードアウトさせてから削除
      setTimeout(() => {
        tooltip.classList.add("fade-out");
        setTimeout(() => tooltip.remove(), 500);
      }, 1000);
    }).catch(err => console.error("コピー失敗:", err));
  });

  // 画像本来のサイズを取得してオーバーレイに表示し、完了後にドラッグを有効化
  const markImageLoaded = () => {
    if (!img.naturalWidth || !img.naturalHeight) return;
    el.dataset.w = String(img.naturalWidth);
    el.dataset.h = String(img.naturalHeight);
    el.querySelector(".size").textContent = `${img.naturalWidth}×${img.naturalHeight}px`;
    el.classList.add("is-loaded");
    el.classList.remove("is-broken");
    if (!el.classList.contains("is-loading")) {
      el.draggable = true;
    }
  };

  img.onload = markImageLoaded;
  img.onerror = () => {
    el.draggable = false;
    delete el.dataset.w;
    delete el.dataset.h;
    el.classList.add("is-broken");
    el.querySelector(".size").textContent = "画像を読み込めませんでした";
  };

  // ハンドラ登録後に表示用サムネイルURLを設定
  img.src = target.thumbUrl;
  if (img.complete && img.naturalWidth > 0) {
    markImageLoaded();
  }

  // ドロップ先に渡すデータ。実寸未取得時はドラッグを抑止し、高解像度URLを渡す
  el.addEventListener("dragstart", (e) => {
    const w = Number(el.dataset.w);
    const h = Number(el.dataset.h);
    if (
      !el.draggable ||
      el.classList.contains("is-loading") ||
      el.classList.contains("is-broken") ||
      !Number.isFinite(w) || w <= 0 ||
      !Number.isFinite(h) || h <= 0 ||
      !target.fullUrl
    ) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData("application/json", JSON.stringify({
      url: target.fullUrl, w, h, meta: target.meta
    }));
  });

  return el;
}

// 他言語版の取得と言語切り替えボタンの設定
function setupLanguageButtons(el, card, target, generation = searchGeneration) {
  // そのカード（同セット・同コレクター番号）の他言語版のみをピンポイントで検索（高速・1リクエストで完結）
  const cacheKey = `${card.set}_${card.collector_number}`;
  const printsUri = `https://api.scryfall.com/cards/search?q=set:${encodeURIComponent(card.set)}+cn:%22${encodeURIComponent(card.collector_number)}%22+lang:any&unique=prints`;

  let fetchPromise = printsCache.get(cacheKey);
  if (!fetchPromise) {
    fetchPromise = fetchScryfall(printsUri)
      .then(data => (data && Array.isArray(data.data)) ? data.data : [])
      .catch(err => {
        if (printsCache.get(cacheKey) === fetchPromise) {
          printsCache.delete(cacheKey);
        }
        throw err;
      });
    printsCache.set(cacheKey, fetchPromise);
  }

  fetchPromise.then(printCards => {
    if (generation !== searchGeneration || !el.isConnected) return;

    const langs = {};
    printCards.forEach(p => {
      let pUrls = null;
      let pName = p.name;
      if (target.faceIndex >= 0 && p.card_faces && p.card_faces[target.faceIndex]) {
        const f = p.card_faces[target.faceIndex];
        pUrls = imageUrlsFromUris(f.image_uris);
        pName = f.printed_name || f.name;
      } else {
        pUrls = getCardImageUrls(p); // 通常カード
        pName = p.printed_name || p.name;
      }

      if (pUrls) {
        langs[p.lang] = {
          fullUrl: pUrls.fullUrl,
          thumbUrl: pUrls.thumbUrl,
          name: pName,
          id: p.id || ""
        };
      }
    });
    renderLangButtons(el, langs, card.lang || "en", target);
  }).catch(err => {
    if (err && err.message === "Canceled by new search") return;
    console.warn("他言語版の取得に失敗:", err);
  });
}

// 言語切り替えボタンのUI生成
function renderLangButtons(el, langs, initialLang, target) {
  const langArea = el.querySelector(".langArea");
  const leftBtn = el.querySelector(".lang-scroll-left");
  const rightBtn = el.querySelector(".lang-scroll-right");

  const flagMap = { 
    ja: "JP", en: "EN", fr: "FR", de: "DE", es: "ES", it: "IT", pt: "PT", ru: "RU", ko: "KR", 
    zhs: "CN", zht: "TW", ph: "Φ", he: "HE", la: "LA", grc: "GR", ar: "AR", sa: "SA" 
  };
  const keys = Object.keys(langs);
  if (keys.length === 0) return;

  langArea.innerHTML = ""; // クリア

  // スクロールボタンの表示・非表示判定
  const updateScrollButtons = () => {
    if (!leftBtn || !rightBtn) return;
    const maxScroll = langArea.scrollWidth - langArea.clientWidth;
    if (maxScroll > 1) {
      leftBtn.classList.toggle("visible", langArea.scrollLeft > 2);
      rightBtn.classList.toggle("visible", langArea.scrollLeft < maxScroll - 2);
    } else {
      leftBtn.classList.remove("visible");
      rightBtn.classList.remove("visible");
    }
  };

  langArea.addEventListener("scroll", updateScrollButtons, { passive: true });

  if (leftBtn) {
    leftBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    leftBtn.onclick = (e) => {
      e.stopPropagation();
      langArea.scrollBy({ left: -60, behavior: "smooth" });
    };
  }

  if (rightBtn) {
    rightBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    rightBtn.onclick = (e) => {
      e.stopPropagation();
      langArea.scrollBy({ left: 60, behavior: "smooth" });
    };
  }

  // 要素サイズ変更時や表示完了時にもスクロール状態を再評価
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => updateScrollButtons());
    ro.observe(langArea);
  }
  requestAnimationFrame(updateScrollButtons);

  // 横スクロール操作の補助（マウスホイール）
  langArea.addEventListener("wheel", (e) => {
    if (e.deltaY) {
      e.preventDefault();
      langArea.scrollLeft += e.deltaY;
    }
  }, { passive: false });

  let currentLang = initialLang && langs[initialLang] ? initialLang : keys[0];

  const updateHighlight = (scrollIntoContainer = false) => {
    langArea.querySelectorAll(".langBtn").forEach(btn => {
      const isActive = btn.dataset.lang === currentLang;
      btn.classList.toggle("active", isActive);
      if (isActive && scrollIntoContainer) {
        // scrollIntoViewは祖先やページ全体をスクロールさせてしまうため、langAreaコンテナ内限定でスクロール
        const cRect = langArea.getBoundingClientRect();
        const bRect = btn.getBoundingClientRect();
        if (bRect.left < cRect.left) {
          langArea.scrollBy({ left: bRect.left - cRect.left - 4, behavior: "smooth" });
        } else if (bRect.right > cRect.right) {
          langArea.scrollBy({ left: bRect.right - cRect.right + 4, behavior: "smooth" });
        }
      }
    });
  };

  const restoreDraggable = () => {
    const w = Number(el.dataset.w);
    const h = Number(el.dataset.h);
    el.draggable = !el.classList.contains("is-broken") && Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0;
  };

  keys.forEach(lang => {
    const btn = document.createElement("button");
    btn.className = "langBtn";
    btn.textContent = flagMap[lang] || lang.toUpperCase();
    btn.dataset.lang = lang;
    
    // ボタンクリック時にカード自体のドラッグが始まらないようにする
    btn.addEventListener("mousedown", (e) => e.stopPropagation());
    btn.onclick = async (e) => {
      e.stopPropagation();
      const item = langs[lang];
      if (!item) return;

      const cardImg = el.querySelector(".card-img");
      if (!cardImg) return;

      // すでに同じ言語かつ同じURLが表示されている場合
      if (currentLang === lang && target.thumbUrl === item.thumbUrl) {
        if (el.classList.contains("is-loading")) {
          // 別言語への切り替え中だった場合はキャンセルして元の状態に戻す
          cardImg._loadId = (cardImg._loadId || 0) + 1;
          el.classList.remove("is-loading");
          restoreDraggable();
        }
        return;
      }

      trackEvent("change_card_language", { target_lang: lang });

      // ロード中エフェクトをカードに付与し、切り替え中はドラッグ不可にする
      el.classList.add("is-loading");
      el.draggable = false;

      const startTime = Date.now();
      const MIN_LOADING_TIME = 200; // チラつき防止およびエフェクト視認のための最小表示時間(ms)

      // 連続切り替え時の競合防止用ID
      const loadId = (cardImg._loadId = (cardImg._loadId || 0) + 1);

      try {
        const preloadedImg = await loadImage(item.thumbUrl);
        if (cardImg._loadId !== loadId || !el.isConnected) return;

        const elapsed = Date.now() - startTime;
        const remaining = Math.max(0, MIN_LOADING_TIME - elapsed);
        if (remaining > 0) {
          await new Promise(r => setTimeout(r, remaining));
          if (cardImg._loadId !== loadId || !el.isConnected) return;
        }

        // プリロード成功後に表示画像・カード名・target・ハイライトを差し替える
        currentLang = lang;
        cardImg.src = preloadedImg.src;
        cardImg.alt = item.name;
        target.fullUrl = item.fullUrl;
        target.thumbUrl = item.thumbUrl;
        target.displayName = item.name;
        if (target.meta) {
          target.meta.name = item.name;
          target.meta.lang = lang;
          target.meta.scryfallId = item.id || "";
        }

        const nameEl = el.querySelector(".name");
        if (nameEl) {
          nameEl.textContent = item.name;
          nameEl.title = item.name;
        }

        if (preloadedImg.naturalWidth && preloadedImg.naturalHeight) {
          el.dataset.w = String(preloadedImg.naturalWidth);
          el.dataset.h = String(preloadedImg.naturalHeight);
          const sizeEl = el.querySelector(".size");
          if (sizeEl) {
            sizeEl.textContent = `${preloadedImg.naturalWidth}×${preloadedImg.naturalHeight}px`;
          }
        }

        el.classList.remove("is-broken");
        el.classList.remove("is-loading");
        el.draggable = true;
        updateHighlight(true);
      } catch (err) {
        if (cardImg._loadId !== loadId) return;
        console.warn("カード画像の読み込みに失敗しました:", item.thumbUrl, err);
        el.classList.remove("is-loading");
        restoreDraggable();
        await showCustomModal({
          title: "画像の読み込み失敗",
          message: "選択した言語のカード画像を読み込めませんでした。",
          okText: "閉じる",
          cancelText: null,
          isDanger: false
        });
      }
    };
    langArea.appendChild(btn);
  });
  
  updateHighlight(false);
}

/**
 * 配置カード配列のスナップショットを作成する（要素も浅くコピーする）
 * @param {Array<Object>} cards
 * @returns {Array<Object>}
 */
function cloneCardsSnapshot(cards) {
  return cards.map(card => ({ ...card, meta: card.meta ? { ...card.meta } : card.meta }));
}

/**
 * Undo/Redoボタンの有効・無効状態を更新する
 */
function updateHistoryButtons() {
  if (ui.undoBtn) ui.undoBtn.disabled = historyIndex <= 0;
  if (ui.redoBtn) ui.redoBtn.disabled = historyIndex >= history.length - 1;
}

/**
 * 回転角を 0 / 90 / 180 / 270 に正規化する
 * @param {*} rot
 * @returns {number}
 */
function normalizeRotation(rot) {
  const n = Number(rot);
  if (!Number.isFinite(n)) return 0;
  const snapped = Math.round(n / 90) * 90;
  return ((snapped % 360) + 360) % 360;
}

/**
 * 現在の設定値を自動保存用に収集・正規化する
 * @returns {Object}
 */
function collectCurrentSettings() {
  const checkedMatch = document.querySelector('input[name="match"]:checked');
  const alignVal = ["left", "center", "right"].includes(ui.settings.align.value)
    ? ui.settings.align.value
    : "center";
  const matchVal = checkedMatch && (checkedMatch.value === "partial" || checkedMatch.value === "exact")
    ? checkedMatch.value
    : "partial";
  const clampedTotalWidth = clampInt(ui.settings.totalWidth.value, 0, 0, 20000);

  return {
    columns: clampInt(ui.settings.columns.value, 1, 1, 20),
    cardWidth: clampInt(ui.settings.cardWidth.value, 200, 50, 2000),
    gap: clampInt(ui.settings.gap.value, 0, 0, 1000),
    totalWidth: clampedTotalWidth > 0 ? clampedTotalWidth : null,
    align: alignVal,
    match: matchVal
  };
}

/**
 * 配置状態と設定を localStorage に自動保存する
 * 容量超過時は data: URL（ローカル画像）を除いて再保存を試みる
 */
function saveAutosave() {
  if (autosaveTimerId !== null) {
    clearTimeout(autosaveTimerId);
    autosaveTimerId = null;
  }

  try {
    if (typeof localStorage === "undefined") return;

    const settings = collectCurrentSettings();
    const buildPayload = (cards) => JSON.stringify({
      version: AUTOSAVE_VERSION,
      savedAt: Date.now(),
      cards: cloneCardsSnapshot(cards),
      settings
    });

    try {
      localStorage.setItem(AUTOSAVE_KEY, buildPayload(droppedCards));
    } catch (err) {
      const nonLocalCards = droppedCards.filter(c => typeof c.url === "string" && !c.url.startsWith("data:"));
      if (nonLocalCards.length < droppedCards.length) {
        try {
          localStorage.setItem(AUTOSAVE_KEY, buildPayload(nonLocalCards));
          console.warn("自動保存の容量上限を超えたため、ローカル画像を除いて保存しました:", err);
          return;
        } catch (retryErr) {
          console.warn("自動保存の再試行に失敗しました:", retryErr);
          return;
        }
      }
      console.warn("自動保存に失敗しました:", err);
    }
  } catch (err) {
    console.warn("自動保存処理でエラーが発生しました:", err);
  }
}

/**
 * 設定変更時など向けにデバウンス付きで自動保存を予約する
 */
function scheduleAutosave() {
  if (autosaveTimerId !== null) {
    clearTimeout(autosaveTimerId);
  }
  autosaveTimerId = setTimeout(() => {
    autosaveTimerId = null;
    saveAutosave();
  }, AUTOSAVE_DEBOUNCE_MS);
}

/**
 * 保存済みカード1件を検証・正規化する
 * @param {*} card
 * @returns {Object|null}
 */
function sanitizeSavedCard(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return null;
  if (typeof card.url !== "string" || !card.url.trim()) return null;
  const w = Number(card.w);
  const h = Number(card.h);
  if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0) return null;

  return {
    url: card.url,
    rotation: normalizeRotation(card.rotation),
    w,
    h,
    ratio: h / w,
    meta: sanitizeMeta(card.meta)
  };
}

/**
 * localStorage から配置状態と設定を検証して復元する
 */
function restoreAutosave() {
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return;

    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.version !== AUTOSAVE_VERSION) {
      return;
    }

    if (parsed.settings && typeof parsed.settings === "object" && !Array.isArray(parsed.settings)) {
      const s = parsed.settings;
      if (s.columns !== undefined && s.columns !== null && s.columns !== "") {
        ui.settings.columns.value = String(clampInt(s.columns, 3, 1, 20));
      }
      if (s.cardWidth !== undefined && s.cardWidth !== null && s.cardWidth !== "") {
        ui.settings.cardWidth.value = String(clampInt(s.cardWidth, 400, 50, 2000));
      }
      if (s.gap !== undefined && s.gap !== null && s.gap !== "") {
        ui.settings.gap.value = String(clampInt(s.gap, 10, 0, 1000));
      }
      if (s.totalWidth === null || s.totalWidth === "") {
        ui.settings.totalWidth.value = "";
      } else if (s.totalWidth !== undefined) {
        const tw = clampInt(s.totalWidth, 0, 0, 20000);
        ui.settings.totalWidth.value = tw > 0 ? String(tw) : "";
      }
      if (["left", "center", "right"].includes(s.align)) {
        ui.settings.align.value = s.align;
      }
      if (s.match === "partial" || s.match === "exact") {
        const radio = document.querySelector(`input[name="match"][value="${s.match}"]`);
        if (radio) radio.checked = true;
      }
    }

    if (Array.isArray(parsed.cards)) {
      droppedCards = parsed.cards.map(sanitizeSavedCard).filter(Boolean);
    }
  } catch (err) {
    console.warn("自動保存データの復元に失敗しました:", err);
    droppedCards = [];
  }
}

/**
 * 現在の droppedCards を履歴に記録する
 */
function recordHistory() {
  if (historyIndex < history.length - 1) {
    history = history.slice(0, historyIndex + 1);
  }
  history.push(cloneCardsSnapshot(droppedCards));
  if (history.length > MAX_HISTORY) {
    history.shift();
  }
  historyIndex = history.length - 1;
  updateHistoryButtons();
  saveAutosave();
}

/**
 * 直前の配置状態へ戻す（Undo）
 * @returns {boolean} 履歴を移動した場合は true
 */
function undo() {
  if (historyIndex <= 0) return false;
  historyIndex--;
  droppedCards = cloneCardsSnapshot(history[historyIndex]);
  renderDropPreview();
  updateSizeInfo();
  updateHistoryButtons();
  saveAutosave();
  return true;
}

/**
 * 取り消した配置状態をやり直す（Redo）
 * @returns {boolean} 履歴を移動した場合は true
 */
function redo() {
  if (historyIndex >= history.length - 1) return false;
  historyIndex++;
  droppedCards = cloneCardsSnapshot(history[historyIndex]);
  renderDropPreview();
  updateSizeInfo();
  updateHistoryButtons();
  saveAutosave();
  return true;
}

/**
 * ドロップされたカード情報を検証して配置リストへ追加する
 * @param {{ url: string, w: number|string, h: number|string }} data
 * @param {number|null} [insertAt=null]
 * @param {string} [method='drop_canvas']
 * @returns {boolean}
 */
function addDroppedCard(data, insertAt = null, method = "drop_canvas") {
  if (!data || typeof data.url !== "string" || !data.url.trim()) return false;
  const cardW = Number(data.w);
  const cardH = Number(data.h);
  if (!Number.isFinite(cardW) || cardW <= 0 || !Number.isFinite(cardH) || cardH <= 0) {
    return false;
  }

  const cardRatio = cardH / cardW;
  const cardItem = {
    url: data.url, rotation: 0, w: cardW, h: cardH, ratio: cardRatio,
    meta: sanitizeMeta(data.meta)
  };
  if (insertAt !== null && insertAt >= 0 && insertAt <= droppedCards.length) {
    droppedCards.splice(insertAt, 0, cardItem);
  } else {
    droppedCards.push(cardItem);
  }

  trackEvent("add_card", { total_cards: droppedCards.length, method });
  renderDropPreview();
  updateSizeInfo();
  recordHistory();
  return true;
}

/**
 * application/json 形式のドロップデータを安全にパースしてカードを追加する
 * @param {string} json
 * @param {number|null} insertAt
 * @param {string} method
 */
function handleCardJsonDrop(json, insertAt, method) {
  if (!json) return;
  try {
    const parsed = JSON.parse(json);
    addDroppedCard(parsed, insertAt, method);
  } catch (err) {
    console.warn("不正なドロップデータを無視しました:", err);
  }
}

ui.dropArea.addEventListener("dragover", (e) => {
  e.preventDefault();
  ui.dropArea.classList.add("dragover");
});
ui.dropArea.addEventListener("dragleave", () => ui.dropArea.classList.remove("dragover"));

// ドロップ処理：新規カードの追加または並び替え
ui.dropArea.addEventListener("drop", (e) => {
  e.preventDefault();
  ui.dropArea.classList.remove("dragover");

  // ローカルファイル（画像）のドロップ処理
  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
    handleFiles(e.dataTransfer.files);
    return;
  }

  // 内部での並び替え（reorder-idxがある場合）はここでは処理せず、各カードのdropイベントで処理する
  if (e.dataTransfer.getData("text/reorder-idx")) return;

  // 検索結果からの新規ドロップ
  const json = e.dataTransfer.getData("application/json");
  handleCardJsonDrop(json, null, "drop_canvas");
});

// 画像追加ボタンのクリックイベント
ui.uploadBtn.addEventListener("click", () => {
  ui.fileInput.click();
});

// ファイル選択時のイベント
ui.fileInput.addEventListener("change", (e) => {
  if (e.target.files && e.target.files.length > 0) {
    handleFiles(e.target.files);
    // 同じファイルを再度選択できるようにリセット
    ui.fileInput.value = "";
  }
});

// ローカル画像を読み込み、角丸の透過処理を行ってからリストに追加する
async function handleFiles(files, insertAt = null) {
  let addedCount = 0;
  let failedCount = 0;
  const addedItems = [];

  for (const file of files) {
    if (!file.type.startsWith("image/")) {
      failedCount++;
      continue;
    }

    try {
      const rawUrl = await readFileAsDataURL(file);
      const processedUrl = await processRoundCorners(rawUrl);
      const img = await loadImage(processedUrl);

      const cardW = img.naturalWidth;
      const cardH = img.naturalHeight;
      if (!cardW || !cardH) {
        throw new Error("画像サイズを取得できませんでした");
      }
      const cardRatio = cardH / cardW;

      addedItems.push({
        url: processedUrl, rotation: 0, w: cardW, h: cardH, ratio: cardRatio,
        meta: sanitizeMeta(buildLocalMeta(file.name || ""))
      });
      addedCount++;
    } catch (err) {
      failedCount++;
      console.error("画像の読み込みに失敗しました:", err);
    }
  }

  if (addedItems.length > 0) {
    if (insertAt !== null && insertAt >= 0 && insertAt <= droppedCards.length) {
      droppedCards.splice(insertAt, 0, ...addedItems);
    } else {
      droppedCards.push(...addedItems);
    }
    renderDropPreview();
    updateSizeInfo();
    recordHistory();
  }

  trackEvent("upload_image", {
    file_count: files.length,
    added_count: addedCount,
    failed_count: failedCount,
    total_cards: droppedCards.length
  });

  if (failedCount > 0) {
    await showCustomModal({
      title: "画像の読み込み失敗",
      message: `${failedCount}件のファイルを読み込めませんでした。対応している画像ファイルか確認してください。`,
      okText: "閉じる",
      cancelText: null,
      isDanger: false
    });
  }
}

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.onerror = (e) => reject(e);
    reader.readAsDataURL(file);
  });
}

// 画像の四隅にある白い背景色を検知し、Flood Fillアルゴリズムで透明化する
async function processRoundCorners(url) {
  const img = await loadImage(url);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  canvas.width = w;
  canvas.height = h;

  ctx.drawImage(img, 0, 0);
  
  const imageData = ctx.getImageData(0, 0, w, h);
  const data = imageData.data;
  const visited = new Uint8Array(w * h); // 訪問済みフラグ

  const tolerance = 40; // 色の許容差
  const whiteThreshold = 200; // 白とみなす輝度の閾値

  const getIdx = (x, y) => (y * w + x) * 4;

  // 指定座標(x,y)を起点に、色が近い領域を塗りつぶす（Flood Fillアルゴリズム）
  const removeCornerColor = (startX, startY) => {
    const startIdx = getIdx(startX, startY);
    const r0 = data[startIdx];
    const g0 = data[startIdx + 1];
    const b0 = data[startIdx + 2];
    const a0 = data[startIdx + 3];

    // 起点がすでに透明、または白っぽくない場合は処理対象外
    if (a0 < 20) return;
    if (r0 < whiteThreshold || g0 < whiteThreshold || b0 < whiteThreshold) return;

    const queue = [[startX, startY]];
    visited[startY * w + startX] = 1;

    // カード内部の白領域まで消さないよう、探索範囲を四隅付近（各辺の25%）に制限する
    const limitX = Math.floor(w * 0.25);
    const limitY = Math.floor(h * 0.25);
    const minX = (startX < w / 2) ? 0 : w - limitX;
    const maxX = (startX < w / 2) ? limitX : w;
    const minY = (startY < h / 2) ? 0 : h - limitY;
    const maxY = (startY < h / 2) ? limitY : h;

    let head = 0;
    while (head < queue.length) {
      const [cx, cy] = queue[head++];
      const idx = getIdx(cx, cy);

      // 色差チェック：許容範囲内であれば透明化対象とする
      if (Math.abs(data[idx] - r0) > tolerance || 
          Math.abs(data[idx+1] - g0) > tolerance || 
          Math.abs(data[idx+2] - b0) > tolerance) {
        continue;
      }

      // 透明化処理
      data[idx + 3] = 0;

      // 4近傍探索
      const neighbors = [[cx+1, cy], [cx-1, cy], [cx, cy+1], [cx, cy-1]];
      for (const [nx, ny] of neighbors) {
        if (nx >= minX && nx < maxX && ny >= minY && ny < maxY) {
          const vIdx = ny * w + nx;
          if (visited[vIdx] === 0) {
            visited[vIdx] = 1;
            queue.push([nx, ny]);
          }
        }
      }
    }
  };

  // 四隅それぞれに対して処理を実行
  removeCornerColor(0, 0);
  removeCornerColor(w - 1, 0);
  removeCornerColor(0, h - 1);
  removeCornerColor(w - 1, h - 1);

  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL("image/png");
}

/**
 * 現在のカードリストと設定値に基づいて、キャンバス上の配置座標とサイズを計算する
 * @returns {object|null} 計算されたレイアウト情報、またはカードがない場合はnull
 */
function calculateLayout() {
  if (droppedCards.length === 0) {
    return null;
  }

  const columns = clampInt(ui.settings.columns.value, 1, 1, 20);
  const cardWidth = clampInt(ui.settings.cardWidth.value, 200, 50, 2000);
  const gap = clampInt(ui.settings.gap.value, 0, 0, 1000);
  const userTotalWidth = clampInt(ui.settings.totalWidth.value, 0, 0, 20000);
  const align = ui.settings.align.value;

  // カードリストを指定列数で分割して行を作成
  const cardRows = [];
  for (let i = 0; i < droppedCards.length; i += columns) {
    cardRows.push(droppedCards.slice(i, i + columns));
  }

  let maxWidth = 0;
  const rowMetrics = cardRows.map(row => {
    let rowW = 0;
    let rowH = 0;
    const items = row.map(card => {
      // 90度回転している場合、幅と高さの比率を入れ替えて計算する
      // 通常: 幅=cardWidth, 高さ=cardWidth*ratio
      // 回転: 幅=cardWidth*ratio, 高さ=cardWidth
      const cardRatio = (Number.isFinite(card.ratio) && card.ratio > 0) ? card.ratio : DEFAULT_CARD_RATIO;
      const isRotated = (card.rotation / 90) % 2 !== 0;
      const w = Math.round(isRotated ? cardWidth * cardRatio : cardWidth);
      const h = Math.round(isRotated ? cardWidth : cardWidth * cardRatio);
      rowW += w;
      rowH = Math.max(rowH, h);
      return { w, h, rotation: card.rotation, url: card.url, ratio: cardRatio, meta: card.meta };
    });
    rowW += Math.max(0, items.length - 1) * gap;
    maxWidth = Math.max(maxWidth, rowW);
    return { width: rowW, height: rowH, items };
  });

  const totalHeight = rowMetrics.reduce((sum, r) => sum + r.height, 0) + Math.max(0, rowMetrics.length - 1) * gap;
  const finalCanvasWidth = userTotalWidth > 0 ? userTotalWidth : maxWidth;

  return {
    rows: rowMetrics,
    totalHeight,
    finalCanvasWidth,
    settings: { columns, cardWidth, gap, align }
  };
}

// プレビュー画面（ドロップエリア）の描画
function renderDropPreview() {
  ui.dropArea.innerHTML = "";
  const layout = calculateLayout();

  if (!layout) {
    ui.dropArea.innerHTML = '<p>ここにカードをドラッグ＆ドロップ</p>';
    ui.dropArea.classList.remove("has-cards");
    return;
  }

  const { rows, finalCanvasWidth, settings } = layout;
  const { gap, align } = settings;

  ui.dropArea.classList.add("has-cards");

  const artboard = document.createElement("div");
  artboard.className = "artboard";
  artboard.style.width = finalCanvasWidth + "px";
  
  rows.forEach((row, rowIdx) => {
    const rowDiv = document.createElement("div");
    rowDiv.className = "canvas-row";
    rowDiv.style.gap = gap + "px";
    rowDiv.style.setProperty("--gap-size", gap + "px");
    if (rowIdx < rows.length - 1) {
      rowDiv.style.marginBottom = gap + "px";
    }
    rowDiv.style.justifyContent = align === "left" ? "flex-start" : align === "right" ? "flex-end" : "center";    

    row.items.forEach((cardData, colIdx) => {
      const idx = rowIdx * settings.columns + colIdx;
      const card = createPreviewCard(cardData, idx);
      rowDiv.appendChild(card);
    });
    artboard.appendChild(rowDiv);
  });

  ui.dropArea.appendChild(artboard);
}

// プレビュー用カード要素の作成とイベント設定
function createPreviewCard(cardData, idx) {
  const template = document.getElementById("preview-card-template");
  const clone = template.content.cloneNode(true);
  const card = clone.querySelector(".canvas-card");

  const isRotated = (cardData.rotation / 90) % 2 !== 0;
  const displayW = cardData.w;
  const displayH = cardData.h;

  card.style.width = displayW + "px";
  card.style.height = displayH + "px";

  // 画像自体の回転処理（CSS transform）
  const imgTransform = `translate(-50%, -50%) rotate(${cardData.rotation}deg)`;
  const imgW = isRotated ? displayH : displayW;
  const imgH = isRotated ? displayW : displayH;

  const img = card.querySelector(".preview-img");
  img.src = cardData.url;
  const metaLabel = formatCardLabel(cardData.meta);
  if (metaLabel) {
    card.title = metaLabel;
    img.alt = metaLabel;
  }
  img.style.width = imgW + "px";
  img.style.height = imgH + "px";
  img.style.transform = imgTransform;

  // ドラッグ＆ドロップによる並び替え処理
  card.addEventListener("dragstart", (e) => {
    e.dataTransfer.setData("text/reorder-idx", idx);
    card.classList.add("dragging");
  });

  // ガイドバー表示制御
  card.addEventListener("dragover", (e) => {
    e.preventDefault();
    const rect = card.getBoundingClientRect();
    const isLeft = e.clientX < rect.left + rect.width / 2;
    if (isLeft) {
      card.classList.add("drop-target-left");
      card.classList.remove("drop-target-right");
    } else {
      card.classList.add("drop-target-right");
      card.classList.remove("drop-target-left");
    }
  });

  card.addEventListener("dragleave", (e) => {
    // 子要素への移動では消さない
    if (card.contains(e.relatedTarget)) return;
    card.classList.remove("drop-target-left", "drop-target-right");
  });
  
  card.addEventListener("drop", (e) => {
    e.preventDefault(); e.stopPropagation();
    ui.dropArea.classList.remove("dragover");
    card.classList.remove("drop-target-left", "drop-target-right");

    const rect = card.getBoundingClientRect();
    const isLeft = e.clientX < rect.left + rect.width / 2;
    let insertAt = isLeft ? idx : idx + 1;

    // プレビューカード上へのローカルファイルドロップも処理する
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFiles(e.dataTransfer.files, insertAt);
      return;
    }

    const fromIdxStr = e.dataTransfer.getData("text/reorder-idx");
    if (fromIdxStr !== "") {
      const fromIdx = parseInt(fromIdxStr, 10);
      if (Number.isInteger(fromIdx) && fromIdx >= 0 && fromIdx < droppedCards.length) {
        // 前から後ろへ移動する場合、削除によってインデックスがずれるのを補正した最終位置を算出
        const targetIdx = fromIdx < insertAt ? insertAt - 1 : insertAt;
        if (targetIdx !== fromIdx) {
          const [item] = droppedCards.splice(fromIdx, 1);
          droppedCards.splice(targetIdx, 0, item);
          trackEvent("reorder_cards");
          renderDropPreview();
          updateSizeInfo();
          recordHistory();
        }
      }
    } else {
      // 新規ドロップ
      const json = e.dataTransfer.getData("application/json");
      handleCardJsonDrop(json, insertAt, "drop_between");
    }
  });
  card.addEventListener("dragend", () => card.classList.remove("dragging"));
  
  // ボタンイベント設定
  card.querySelector(".remove-btn").onclick = (e) => {
    e.stopPropagation();
    droppedCards.splice(idx, 1);
    trackEvent("remove_card", { remaining_cards: droppedCards.length });
    renderDropPreview(); updateSizeInfo();
    recordHistory();
  };

  const currentCardData = droppedCards[idx];
  card.querySelector(".rotate-l").onclick = (e) => {
    e.stopPropagation();
    currentCardData.rotation = (currentCardData.rotation - 90 + 360) % 360;
    trackEvent("rotate_card", { direction: "left", rotation: currentCardData.rotation });
    renderDropPreview(); updateSizeInfo();
    recordHistory();
  };
  card.querySelector(".rotate-r").onclick = (e) => {
    e.stopPropagation();
    currentCardData.rotation = (currentCardData.rotation + 90) % 360;
    trackEvent("rotate_card", { direction: "right", rotation: currentCardData.rotation });
    renderDropPreview(); updateSizeInfo();
    recordHistory();
  };

  return card;
}

// ----------------------------------------------------------------------------
// 出力（ダウンロード／クリップボードコピー）
// ----------------------------------------------------------------------------
const OUTPUT_FORMATS = {
  png: { mime: "image/png", ext: "png" },
  jpeg: { mime: "image/jpeg", ext: "jpg" },
  webp: { mime: "image/webp", ext: "webp" }
};
const OUTPUT_BACKGROUNDS = ["transparent", "white", "black"];
const OUTPUT_QUALITY = 0.92;
const OUTPUT_PREFS_KEY = "mtgTileMaker.outputPrefs";

/**
 * 保存済みの出力形式・背景を localStorage から復元する
 */
function loadOutputPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(OUTPUT_PREFS_KEY) || "null");
    if (saved && typeof saved === "object") {
      if (OUTPUT_FORMATS[saved.format]) ui.outputFormat.value = saved.format;
      if (OUTPUT_BACKGROUNDS.includes(saved.background)) ui.outputBackground.value = saved.background;
    }
  } catch (err) {
    console.debug("出力設定の復元に失敗:", err);
  }
}

/**
 * 現在の出力形式・背景を localStorage へ保存する
 */
function saveOutputPrefs() {
  try {
    localStorage.setItem(OUTPUT_PREFS_KEY, JSON.stringify({
      format: ui.outputFormat.value,
      background: ui.outputBackground.value
    }));
  } catch (err) {
    console.debug("出力設定の保存に失敗:", err);
  }
}

/**
 * 出力用Canvasを組み立てる（ダウンロードとコピーの共通処理）
 * サイズ上限・読み込み失敗の確認モーダルもここで行う
 * @param {string} background "transparent" | "white" | "black"
 * @returns {Promise<{ canvas: HTMLCanvasElement, layout: Object, failedCount: number } | null>}
 *   0枚・サイズ超過・キャンセル時は null
 */
async function buildOutputCanvas(background) {
  const layout = calculateLayout();
  if (!layout) return null;

  const { rows, totalHeight, finalCanvasWidth, settings } = layout;
  const { gap, align } = settings;

  // Canvasのサイズ上限チェック
  if (
    finalCanvasWidth <= 0 ||
    totalHeight <= 0 ||
    finalCanvasWidth > MAX_CANVAS_DIMENSION ||
    totalHeight > MAX_CANVAS_DIMENSION ||
    finalCanvasWidth * totalHeight > MAX_CANVAS_AREA
  ) {
    await showCustomModal({
      title: "出力サイズが大きすぎます",
      message: `出力サイズ（${finalCanvasWidth} × ${totalHeight}px）が上限を超えています。カード幅や出力画像幅、配置枚数を減らしてください。`,
      okText: "閉じる",
      cancelText: null,
      isDanger: false
    });
    return null;
  }

  // 高解像度画像を並列取得（高速化）
  const imgs = await Promise.all(
    droppedCards.map(c => loadImage(c.url).catch(e => {
      console.warn("画像のロードをスキップ:", c.url, e);
      return null;
    }))
  );

  const failedCount = imgs.filter(img => !img).length;
  if (failedCount > 0) {
    const proceed = await showCustomModal({
      title: "画像の読み込み失敗",
      message: `${failedCount}枚の画像を読み込めませんでした。空白のまま生成しますか？`,
      okText: "生成する",
      cancelText: "キャンセル",
      isDanger: false
    });
    if (!proceed) return null;
  }

  // Canvasの作成
  const canvas = document.createElement("canvas");
  canvas.width = finalCanvasWidth;
  canvas.height = totalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2Dコンテキストを取得できませんでした");
  }

  // 背景色（白・黒の場合は全面を塗りつぶす）
  if (background === "white" || background === "black") {
    ctx.fillStyle = background === "white" ? "#ffffff" : "#000000";
    ctx.fillRect(0, 0, finalCanvasWidth, totalHeight);
  }

  let currentY = 0;
  rows.forEach((row, rowIdx) => {
    // 行ごとの配置開始X座標（左揃え、中央揃え、右揃え、はみ出し時は0に制限）
    let currentX = (align === "center")
      ? Math.max(0, (finalCanvasWidth - row.width) / 2)
      : (align === "right")
        ? Math.max(0, finalCanvasWidth - row.width)
        : 0;

    row.items.forEach((item, itemIdx) => {
      const cardIdx = rowIdx * settings.columns + itemIdx;
      const img = imgs[cardIdx];
      if (!img) { currentX += item.w + gap; return; }

      ctx.save();
      const cx = currentX + item.w / 2;
      const cy = currentY + item.h / 2;
      // 回転の中心となる座標へ移動
      ctx.translate(cx, cy);
      // Canvasコンテキストを回転させて描画
      ctx.rotate(item.rotation * Math.PI / 180);

      const isRotated = (item.rotation / 90) % 2 !== 0;
      // 回転している場合、描画する画像の幅と高さを入れ替える必要がある
      // (コンテキストが回転しているため、描画矩形は元の向きで指定する)
      const drawW = isRotated ? item.h : item.w;
      const drawH = isRotated ? item.w : item.h;

      ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();

      currentX += item.w + gap;
    });
    currentY += row.height + gap;
  });

  return { canvas, layout, failedCount };
}

/**
 * Canvas を Blob に変換する（Promise版 toBlob）
 * @param {HTMLCanvasElement} canvas
 * @param {string} mime
 * @param {number} [quality]
 * @returns {Promise<Blob>}
 */
function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("画像データの生成に失敗しました"));
    }, mime, quality);
  });
}

/**
 * 出力処理のボタン状態管理とエラー表示を共通化するラッパー
 * @param {HTMLButtonElement} btn
 * @param {string} busyText
 * @param {() => Promise<void>} task
 */
async function runOutputTask(btn, busyText, task) {
  const originalText = btn.textContent;
  ui.generateBtn.disabled = true;
  ui.copyImageBtn.disabled = true;
  btn.textContent = busyText;
  try {
    await task();
  } catch (err) {
    console.error("画像出力に失敗しました:", err);
    await showCustomModal({
      title: "画像生成エラー",
      message: "画像の生成に失敗しました。出力サイズやカード枚数を調整して再度お試しください。",
      okText: "閉じる",
      cancelText: null,
      isDanger: false
    });
  } finally {
    ui.generateBtn.disabled = false;
    ui.copyImageBtn.disabled = false;
    if (btn.textContent === busyText) btn.textContent = originalText;
  }
}

// 最終的な画像を生成してダウンロードする
ui.generateBtn.addEventListener("click", async () => {
  if (droppedCards.length === 0) return;

  await runOutputTask(ui.generateBtn, "生成中...", async () => {
    const format = OUTPUT_FORMATS[ui.outputFormat.value] ? ui.outputFormat.value : "png";
    const selectedBg = OUTPUT_BACKGROUNDS.includes(ui.outputBackground.value) ? ui.outputBackground.value : "transparent";
    // JPEGは透明を持てないため、透明指定でも白背景にする
    const background = (format === "jpeg" && selectedBg === "transparent") ? "white" : selectedBg;

    const built = await buildOutputCanvas(background);
    if (!built) return;
    const { canvas, layout, failedCount } = built;

    const spec = OUTPUT_FORMATS[format];
    const blob = await canvasToBlob(canvas, spec.mime, format === "png" ? undefined : OUTPUT_QUALITY);

    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.download = `MTG-Tile_${new Date().toISOString().slice(0, 10)}_${Date.now()}.${spec.ext}`;
    link.href = blobUrl;
    link.click();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);

    trackEvent("generate_image", {
      card_count: droppedCards.length,
      columns: layout.settings.columns,
      canvas_width: layout.finalCanvasWidth,
      canvas_height: layout.totalHeight,
      failed_count: failedCount,
      format,
      background
    });
  });
});

// 生成画像をPNGでクリップボードへコピーする
ui.copyImageBtn.addEventListener("click", async () => {
  if (droppedCards.length === 0) return;

  const originalText = ui.copyImageBtn.textContent;
  let copied = false;

  await runOutputTask(ui.copyImageBtn, "生成中...", async () => {
    if (!navigator.clipboard || typeof navigator.clipboard.write !== "function" || typeof window.ClipboardItem !== "function") {
      await showCustomModal({
        title: "コピーできません",
        message: "この環境ではクリップボードへの画像コピーを利用できません。「画像生成」でダウンロードして保存してください。",
        okText: "閉じる",
        cancelText: null,
        isDanger: false
      });
      return;
    }

    const selectedBg = OUTPUT_BACKGROUNDS.includes(ui.outputBackground.value) ? ui.outputBackground.value : "transparent";
    const built = await buildOutputCanvas(selectedBg);
    if (!built) return;

    try {
      const blob = await canvasToBlob(built.canvas, "image/png");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    } catch (err) {
      console.warn("画像のコピーに失敗:", err);
      await showCustomModal({
        title: "コピー失敗",
        message: "画像をクリップボードにコピーできませんでした。「画像生成」でダウンロードして保存してください。",
        okText: "閉じる",
        cancelText: null,
        isDanger: false
      });
      return;
    }

    copied = true;
    trackEvent("copy_image", {
      card_count: droppedCards.length,
      canvas_width: built.layout.finalCanvasWidth,
      canvas_height: built.layout.totalHeight,
      failed_count: built.failedCount,
      background: selectedBg
    });
  });

  if (copied) {
    ui.copyImageBtn.textContent = "コピーしました";
    setTimeout(() => { ui.copyImageBtn.textContent = originalText; }, 1500);
  }
});

ui.outputFormat.addEventListener("change", saveOutputPrefs);
ui.outputBackground.addEventListener("change", saveOutputPrefs);
loadOutputPrefs();

/**
 * カスタム確認・通知モーダル（ブラウザのalert/confirmに依存しない）
 * @param {Object} options
 * @param {string} options.title - モーダル見出し
 * @param {string} options.message - メッセージ本文
 * @param {string} [options.okText='OK'] - 確定ボタンのテキスト
 * @param {string|null} [options.cancelText='キャンセル'] - キャンセルボタンのテキスト（nullの場合は非表示）
 * @param {boolean} [options.isDanger=false] - 確定ボタンを危険色（赤）にするか
 * @returns {Promise<boolean>} OKが押されたらtrue、キャンセルや外側クリックはfalse
 */
function showCustomModal({ title, message, okText = "OK", cancelText = "キャンセル", isDanger = false }) {
  return new Promise((resolve) => {
    const modal = document.getElementById("confirmModal");
    const titleEl = document.getElementById("confirmModalTitle");
    const messageEl = document.getElementById("confirmModalMessage");
    const okBtn = document.getElementById("confirmModalOkBtn");
    const cancelBtn = document.getElementById("confirmModalCancelBtn");

    titleEl.textContent = title;
    messageEl.textContent = message;
    okBtn.textContent = okText;
    okBtn.className = isDanger ? "danger-btn" : "primary-btn";

    if (cancelText) {
      cancelBtn.style.display = "block";
      cancelBtn.textContent = cancelText;
    } else {
      cancelBtn.style.display = "none";
    }

    modal.classList.add("show");

    const cleanup = () => {
      modal.classList.remove("show");
      okBtn.removeEventListener("click", onOk);
      cancelBtn.removeEventListener("click", onCancel);
      modal.removeEventListener("click", onOverlay);
      window.removeEventListener("keydown", onKeyDown);
    };

    const onOk = () => {
      cleanup();
      resolve(true);
    };

    const onCancel = () => {
      cleanup();
      resolve(false);
    };

    const onOverlay = (e) => {
      if (e.target === modal) {
        cleanup();
        resolve(false);
      }
    };

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cleanup();
        resolve(false);
      }
    };

    okBtn.addEventListener("click", onOk);
    cancelBtn.addEventListener("click", onCancel);
    modal.addEventListener("click", onOverlay);
    window.addEventListener("keydown", onKeyDown);
  });
}

ui.clearBtn.addEventListener("click", async () => {
  if (droppedCards.length === 0) {
    await showCustomModal({
      title: "お知らせ",
      message: "キャンバスに配置されたカードがありません。",
      okText: "閉じる",
      cancelText: null,
      isDanger: false
    });
    return;
  }

  const confirmed = await showCustomModal({
    title: "キャンバスのクリア",
    message: "キャンバスに配置したカードをすべて削除しますか？",
    okText: "削除する",
    cancelText: "キャンセル",
    isDanger: true
  });

  if (!confirmed) return;

  droppedCards = [];
  trackEvent("clear_canvas");
  renderDropPreview();
  updateSizeInfo();
  recordHistory();
});

// Undo / Redo ボタンとキーボードショートカット
if (ui.undoBtn) {
  ui.undoBtn.addEventListener("click", () => undo());
}
if (ui.redoBtn) {
  ui.redoBtn.addEventListener("click", () => redo());
}

function isEditableTarget(el) {
  if (!el || typeof el !== "object") return false;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === "function" && el.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
}

window.addEventListener("keydown", (e) => {
  if (e.altKey || !(e.ctrlKey || e.metaKey)) return;
  if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;

  const confirmModal = document.getElementById("confirmModal");
  if (
    (ui.infoModal && ui.infoModal.classList.contains("show")) ||
    (confirmModal && confirmModal.classList.contains("show"))
  ) {
    return;
  }

  const key = (e.key || "").toLowerCase();
  if (key === "z" && !e.shiftKey) {
    if (undo()) {
      e.preventDefault();
    }
  } else if ((key === "z" && e.shiftKey) || (key === "y" && e.ctrlKey && !e.metaKey && !e.shiftKey)) {
    if (redo()) {
      e.preventDefault();
    }
  }
});


// 配置リストをコピーするボタン
if (ui.copyListBtn) {
  ui.copyListBtn.addEventListener("click", async () => {
    if (droppedCards.length === 0) return;
    const text = droppedCards
      .map((c, i) => `${i + 1}. ${formatCardLabel(c.meta)}`.trimEnd())
      .join("\n");
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(text);
      const original = ui.copyListBtn.dataset.label || (ui.copyListBtn.dataset.label = ui.copyListBtn.textContent);
      ui.copyListBtn.textContent = "コピーしました";
      setTimeout(() => { ui.copyListBtn.textContent = original; }, 1500);
    } catch (err) {
      console.warn("配置リストのコピーに失敗:", err);
      await showCustomModal({
        title: "コピー失敗",
        message: "クリップボードにコピーできませんでした。",
        okText: "閉じる",
        cancelText: null,
        isDanger: false
      });
    }
  });
}

// 出力予定サイズの情報を更新して表示する
function updateSizeInfo() {
  if (ui.copyListBtn) ui.copyListBtn.disabled = droppedCards.length === 0;
  const layout = calculateLayout();
  if (!layout) {
    ui.sizeInfo.textContent = "出力予定: ―";
    return;
  }
  ui.sizeInfo.textContent = `出力予定: ${layout.finalCanvasWidth} × ${layout.totalHeight}px`;
}

// ----------------------------------------------------------------------------
// カード名リスト一括追加
// ----------------------------------------------------------------------------
const BULK_OPTIONS_KEY = "mtgTileMaker.bulkOptions";
const BULK_MAX_PER_LINE = 100;
const BULK_MAX_TOTAL = 300;
const BULK_IGNORED_LINES = /^(deck|sideboard|commander|companion|mainboard|maybeboard)$/i;

const bulkUi = {
  tabSingle: document.getElementById("tabSingle"),
  tabBulk: document.getElementById("tabBulk"),
  matchOptions: document.getElementById("matchOptions"),
  singlePane: document.getElementById("singlePane"),
  bulkPane: document.getElementById("bulkPane"),
  text: document.getElementById("bulkText"),
  lang: document.getElementById("bulkLang"),
  version: document.getElementById("bulkVersion"),
  mode: document.getElementById("bulkMode"),
  runBtn: document.getElementById("bulkRunBtn"),
  progress: document.getElementById("bulkProgress")
};
let bulkRunning = false;
let bulkCancelRequested = false;

/**
 * 一括追加テキストを解釈して行ごとのエントリに変換する
 * @param {string} text
 * @returns {{ entries: Array<{ name: string, qty: number, set: string, cn: string, capped: boolean }>, truncated: boolean }}
 */
function parseBulkList(text) {
  const entries = [];
  let total = 0;
  let truncated = false;

  for (const rawLine of String(text || "").split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (BULK_IGNORED_LINES.test(line)) continue;
    line = line.replace(/^SB:\s*/i, "").trim();
    if (!line) continue;

    let qty = 1;
    const qtyMatch = line.match(/^(\d{1,4})(?:\s*[x×]\s*|\s+)(.+)$/i);
    if (qtyMatch) {
      qty = parseInt(qtyMatch[1], 10);
      line = qtyMatch[2].trim();
    }
    if (qty < 1) continue;

    let set = "";
    let cn = "";
    const setMatch = line.match(/^(.*?)\s*\(([A-Za-z0-9]{2,6})\)\s*([A-Za-z0-9★\-]+)?\s*$/);
    if (setMatch && setMatch[1].trim()) {
      line = setMatch[1].trim();
      set = setMatch[2].toLowerCase();
      cn = setMatch[3] || "";
    }
    if (!line) continue;

    let capped = false;
    if (qty > BULK_MAX_PER_LINE) {
      qty = BULK_MAX_PER_LINE;
      capped = true;
    }
    if (total >= BULK_MAX_TOTAL) {
      truncated = true;
      break;
    }
    if (total + qty > BULK_MAX_TOTAL) {
      qty = BULK_MAX_TOTAL - total;
      truncated = true;
      capped = true;
    }
    total += qty;
    entries.push({ name: line, qty, set, cn, capped });
    if (truncated) break;
  }

  return { entries, truncated };
}

/**
 * 言語に応じてカード名のコロン・クォートを正規化する（1枚検索と同じ規則）
 * @param {string} name
 * @param {string} lang
 * @returns {string}
 */
function normalizeNameForLang(name, lang) {
  const n = name.replace(/"/g, "").trim();
  return lang === "ja" ? n.replace(/:/g, "：") : n.replace(/：/g, ":");
}

/**
 * 候補（完全一致した全版）から採用する1版を選ぶ
 * @param {Array<Object>} cards
 * @param {"latest"|"oldest"} version
 * @returns {Object|null}
 */
function pickBulkCandidate(cards, version) {
  const hasImage = (c) => !!(c.image_uris || (c.card_faces || []).some(f => f.image_uris));
  const isToken = (c) => ["token", "double_faced_token", "emblem"].includes(c.layout);
  let pool = cards.filter(c => hasImage(c) && Array.isArray(c.games) && c.games.includes("paper") && !isToken(c));
  if (pool.length === 0) pool = cards.filter(hasImage);
  if (pool.length === 0) return null;

  const dir = version === "oldest" ? 1 : -1;
  pool = pool.slice().sort((a, b) => {
    const da = a.released_at || "";
    const db = b.released_at || "";
    if (da !== db) return da < db ? -dir : dir;
    const na = parseInt(a.collector_number, 10);
    const nb = parseInt(b.collector_number, 10);
    const va = Number.isFinite(na) ? na : Number.MAX_SAFE_INTEGER;
    const vb = Number.isFinite(nb) ? nb : Number.MAX_SAFE_INTEGER;
    return va - vb;
  });
  return pool[0];
}

/**
 * 採用したカードから配置用の画像URLとメタデータを作る（入力名に一致する面を優先、無ければ表面）
 * @param {Object} card
 * @param {string} name
 * @returns {{ fullUrl: string, thumbUrl: string, meta: Object } | null}
 */
function pickBulkTarget(card, name) {
  for (const face of getMatchedFaces(card, name)) {
    const urls = imageUrlsFromUris(face.image_uris);
    if (urls) {
      return { ...urls, meta: buildCardMeta(card, face, card.card_faces.indexOf(face)) };
    }
  }
  if (card.image_uris) {
    const urls = imageUrlsFromUris(card.image_uris);
    if (urls) return { ...urls, meta: buildCardMeta(card, null, -1) };
  }
  if (card.card_faces && card.card_faces[0] && card.card_faces[0].image_uris) {
    const urls = imageUrlsFromUris(card.card_faces[0].image_uris);
    if (urls) return { ...urls, meta: buildCardMeta(card, card.card_faces[0], 0) };
  }
  return null;
}

/**
 * 1エントリを解決して配置用データ（URL・寸法・メタ）を返す。見つからなければ null
 * @param {{ name: string, set: string, cn: string }} entry
 * @param {{ lang: string, version: string }} opts
 * @returns {Promise<{ url: string, w: number, h: number, meta: Object } | null>}
 */
async function resolveBulkEntry(entry, opts) {
  const langs = opts.lang === "en" ? ["en", "ja"] : ["ja", "en"];
  const order = "released";
  const dir = opts.version === "oldest" ? "asc" : "desc";
  let card = null;

  // セット表記がある場合は、そのセット・コレクター番号の版を優先する
  if (entry.set && /^[a-z0-9]{2,6}$/i.test(entry.set)) {
    for (const lang of langs) {
      const nameForLang = normalizeNameForLang(entry.name, lang);
      const cnPart = entry.cn ? ` cn:"${entry.cn.replace(/"/g, "")}"` : ` !"${nameForLang}"`;
      const res = await fetchCardsByQuery(`set:${entry.set}${cnPart} lang:${lang}`, () => true, order, dir);
      if (!res) continue;
      const normCompare = normalizeForCompare(nameForLang);
      const matched = res.cards.filter(c => cardMatchesExactName(c, normCompare));
      card = pickBulkCandidate(matched, opts.version);
      if (card) break;
    }
  }

  // 通常の名前検索（完全一致）。優先言語で見つからなければ次の言語を試す
  if (!card) {
    for (const lang of langs) {
      const res = await fetchExactCards(normalizeNameForLang(entry.name, lang), lang, () => true, order, dir);
      if (!res || res.cards.length === 0) continue;
      card = pickBulkCandidate(res.cards, opts.version);
      if (card) break;
    }
  }
  if (!card) return null;

  const target = pickBulkTarget(card, normalizeNameForLang(entry.name, card.lang === "ja" ? "ja" : "en"));
  if (!target) return null;

  // 寸法はサムネイル画像を読み込んで取得する（ドラッグ追加と同じ扱い）
  const img = await loadImage(target.thumbUrl);
  if (!img.naturalWidth || !img.naturalHeight) return null;
  return { url: target.fullUrl, w: img.naturalWidth, h: img.naturalHeight, meta: target.meta };
}

function appendBulkLine(cls, text) {
  const div = document.createElement("div");
  div.className = `bulk-line ${cls}`;
  div.textContent = text;
  bulkUi.progress.appendChild(div);
  bulkUi.progress.scrollTop = bulkUi.progress.scrollHeight;
  return div;
}

/**
 * 一括追加の実行中は入力・オプション・タブ切り替えを無効にする
 * @param {boolean} running
 */
function setBulkRunning(running) {
  bulkRunning = running;
  [bulkUi.text, bulkUi.lang, bulkUi.version, bulkUi.mode, bulkUi.tabSingle, bulkUi.tabBulk].forEach(el => { el.disabled = running; });
  bulkUi.runBtn.textContent = running ? "キャンセル" : "リストから追加";
  bulkUi.runBtn.classList.toggle("running", running);
}

/**
 * リスト一括追加を実行する（1件ずつ順に処理し、全体でUndo履歴は1件）
 */
async function runBulkAdd() {
  const { entries, truncated } = parseBulkList(bulkUi.text.value);
  bulkUi.progress.textContent = "";
  if (entries.length === 0) {
    appendBulkLine("note", "追加できる行がありません。");
    return;
  }

  const opts = { lang: bulkUi.lang.value, version: bulkUi.version.value };
  const replaceMode = bulkUi.mode.value === "replace";
  const hadCards = droppedCards.length > 0;
  let added = 0;
  let failed = 0;
  let changed = false;
  let canceled = false;
  const cache = new Map();

  bulkCancelRequested = false;
  setBulkRunning(true);

  // 進行中の1枚検索の未処理リクエストを破棄して専有する
  searchGeneration++;
  isSearching = false;
  clearApiQueue();
  if (langObserver) {
    langObserver.disconnect();
    langObserver = null;
  }

  if (replaceMode && hadCards) {
    droppedCards = [];
    renderDropPreview();
    updateSizeInfo();
    changed = true;
  }

  try {
    for (const entry of entries) {
      if (bulkCancelRequested) {
        canceled = true;
        break;
      }

      const key = `${entry.name}|${entry.set}|${entry.cn}|${opts.lang}|${opts.version}`;
      let resolved;
      try {
        if (cache.has(key)) {
          resolved = cache.get(key);
        } else {
          resolved = await resolveBulkEntry(entry, opts);
          cache.set(key, resolved);
        }
      } catch (err) {
        console.warn("一括追加の解決に失敗:", entry.name, err);
        resolved = null;
      }

      if (!resolved) {
        failed++;
        appendBulkLine("fail", `✕ ${entry.name} は見つかりません`);
        continue;
      }

      for (let i = 0; i < entry.qty; i++) {
        droppedCards.push({
          url: resolved.url,
          rotation: 0,
          w: resolved.w,
          h: resolved.h,
          ratio: resolved.h / resolved.w,
          meta: sanitizeMeta(resolved.meta)
        });
      }
      added += entry.qty;
      changed = true;
      renderDropPreview();
      updateSizeInfo();
      appendBulkLine("ok", `✓ ${entry.name} ×${entry.qty}${entry.capped ? "（枚数を制限）" : ""}`);
    }
  } finally {
    if (changed) recordHistory();
    setBulkRunning(false);
  }

  if (truncated) {
    appendBulkLine("note", `上限（1行${BULK_MAX_PER_LINE}枚・全体${BULK_MAX_TOTAL}枚）を超えた分は打ち切りました。`);
  }
  const summary = document.createElement("div");
  summary.className = "bulk-summary";
  summary.textContent = `${canceled ? "キャンセルしました: " : ""}${added}枚追加、${failed}件失敗`;
  bulkUi.progress.appendChild(summary);
  bulkUi.progress.scrollTop = bulkUi.progress.scrollHeight;

  trackEvent("bulk_add", { line_count: entries.length, added_count: added, failed_count: failed });
}

function setSearchTab(tab) {
  const bulk = tab === "bulk";
  bulkUi.tabSingle.classList.toggle("active", !bulk);
  bulkUi.tabBulk.classList.toggle("active", bulk);
  bulkUi.tabSingle.setAttribute("aria-selected", String(!bulk));
  bulkUi.tabBulk.setAttribute("aria-selected", String(bulk));
  bulkUi.singlePane.hidden = bulk;
  bulkUi.matchOptions.hidden = bulk;
  bulkUi.bulkPane.hidden = !bulk;
}

function saveBulkOptions() {
  try {
    localStorage.setItem(BULK_OPTIONS_KEY, JSON.stringify({
      lang: bulkUi.lang.value,
      version: bulkUi.version.value,
      mode: bulkUi.mode.value
    }));
  } catch (err) {
    console.debug("一括追加オプションの保存に失敗:", err);
  }
}

function loadBulkOptions() {
  try {
    const saved = JSON.parse(localStorage.getItem(BULK_OPTIONS_KEY) || "null");
    if (saved && typeof saved === "object") {
      if (saved.lang === "ja" || saved.lang === "en") bulkUi.lang.value = saved.lang;
      if (saved.version === "latest" || saved.version === "oldest") bulkUi.version.value = saved.version;
      if (saved.mode === "append" || saved.mode === "replace") bulkUi.mode.value = saved.mode;
    }
  } catch (err) {
    console.debug("一括追加オプションの復元に失敗:", err);
  }
}

if (bulkUi.runBtn) {
  bulkUi.tabSingle.addEventListener("click", () => { if (!bulkRunning) setSearchTab("single"); });
  bulkUi.tabBulk.addEventListener("click", () => { if (!bulkRunning) setSearchTab("bulk"); });
  bulkUi.runBtn.addEventListener("click", () => {
    if (bulkRunning) {
      bulkCancelRequested = true;
      bulkUi.runBtn.disabled = true;
      setTimeout(() => { bulkUi.runBtn.disabled = false; }, 300);
      return;
    }
    runBulkAdd();
  });
  [bulkUi.lang, bulkUi.version, bulkUi.mode].forEach(el => el.addEventListener("change", saveBulkOptions));
  loadBulkOptions();
}

// 設定入力欄の変更イベントリスナー
["columns", "cardWidth", "gap", "totalWidth", "align"].forEach(id => {
  document.getElementById(id).addEventListener("input", () => {
    renderDropPreview();
    updateSizeInfo();
    scheduleAutosave();
  });
});

// 検索一致方式（部分一致／完全一致）の変更も自動保存する
document.querySelectorAll('input[name="match"]').forEach(radio => {
  radio.addEventListener("change", () => {
    scheduleAutosave();
  });
});

// タブを閉じる／リロードする直前にデバウンス待ちの未保存状態を確定保存する
window.addEventListener("beforeunload", () => {
  saveAutosave();
});

// 起動時の復元と初期描画（復元した配置をUndo履歴の初期状態にする）
restoreAutosave();
history = [cloneCardsSnapshot(droppedCards)];
historyIndex = 0;
renderDropPreview();
updateSizeInfo();
updateHistoryButtons();

// インフォメーションモーダルの制御
if (ui.appVersion) {
  const version = typeof window.APP_VERSION === "string" ? window.APP_VERSION.trim() : "";
  ui.appVersion.textContent = version || "不明";
}

ui.infoBtn.addEventListener("click", () => {
  ui.infoModal.classList.add("show");
  trackEvent("view_about");
});
ui.closeModalBtn.addEventListener("click", () => {
  ui.infoModal.classList.remove("show");
});
ui.infoModal.addEventListener("click", (e) => {
  if (e.target === ui.infoModal) {
    ui.infoModal.classList.remove("show");
  }
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && ui.infoModal.classList.contains("show")) {
    ui.infoModal.classList.remove("show");
  }
});

