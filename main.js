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

const ui = {
  results: document.getElementById("results"),
  dropArea: document.getElementById("dropArea"),
  searchInput: document.getElementById("searchInput"),
  searchBtn: document.getElementById("searchBtn"),
  generateBtn: document.getElementById("generateBtn"),
  infoBtn: document.getElementById("infoBtn"),
  infoModal: document.getElementById("infoModal"),
  closeModalBtn: document.getElementById("closeModalBtn"),
  uploadBtn: document.getElementById("uploadBtn"),
  fileInput: document.getElementById("fileInput"),
  clearBtn: document.getElementById("clearBtn"),
  sizeInfo: document.getElementById("sizeInfo"),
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
// ドロップされたカードのリスト。回転状態もここで管理する
let droppedCards = []; // Array<{ url: string, rotation: number }>
// 最初にドロップされた画像のサイズを基準とし、以降の画像のアスペクト比計算に使用する
let baseImageSize = null; // { w: number, h: number }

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
 * カードオブジェクトから画像URLを取得
 * 両面カードの場合、検索クエリに一致する面を優先して返すロジックを含む
 * @param {Object} card Scryfall APIから返却されたカードオブジェクト
 * @param {string|null} query 検索クエリ
 * @returns {string} 画像URL
 */
function getCardImageUrl(card, query = null) {
  // 両面カードかつクエリがある場合、名前にマッチする面を探索
  if (query && card.card_faces && card.card_faces.length > 1) {
    const normQ = normalizeForCompare(query);
    const matchedFaces = card.card_faces.filter(face => {
      const n = normalizeForCompare(face.name);
      const pn = normalizeForCompare(face.printed_name);
      return (n && n.includes(normQ)) || (pn && pn.includes(normQ));
    });

    if (matchedFaces.length > 0) {
      // 完全一致 > 前方一致 > 部分一致 の順で優先度を決定
      matchedFaces.sort((a, b) => {
        const getScore = (f) => {
          const n = normalizeForCompare(f.name);
          const pn = normalizeForCompare(f.printed_name);
          if (n === normQ || pn === normQ) return 0; // 完全一致
          if (n.startsWith(normQ) || pn.startsWith(normQ)) return 1; // 前方一致
          return 2; // 部分一致
        };
        return getScore(a) - getScore(b);
      });

      const bestFace = matchedFaces[0];
      if (bestFace.image_uris) {
        return bestFace.image_uris.png || bestFace.image_uris.normal;
      }
    }
  }

  // 通常カードまたはフォールバック
  if (card.image_uris) {
    return card.image_uris.png || card.image_uris.normal;
  } else if (card.card_faces && card.card_faces[0].image_uris) {
    return card.card_faces[0].image_uris.png || card.card_faces[0].image_uris.normal;
  }
  return "";
}

/**
 * 画像をロードし、Canvasで操作可能にするためにCORS設定を行う
 * @param {string} url
 * @returns {Promise<HTMLImageElement>}
 */
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (url.startsWith("data:")) {
      img.src = url;
    } else {
      img.crossOrigin = "anonymous";
      // ブラウザキャッシュがCORSヘッダーを含まない場合があるため、セッション単位のタイムスタンプでキャッシュを回避
      img.src = url + (url.includes('?') ? '&' : '?') + "t=" + SESSION_TS;
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`画像の読み込みに失敗: ${url}`));
  });
}

// ----------------------------------------------------------------------------
// 4. API処理（キューシステム）
// ----------------------------------------------------------------------------
// APIリクエストを直列化して実行するためのキュー
const apiQueue = [];
let isApiProcessing = false;
// 他言語版カード一覧のレスポンスキャッシュ（重複フェッチ防止）
const printsCache = new Map();

/**
 * 進行中の低優先度APIキューを全て破棄する（新しい検索が開始された時など）
 */
function clearApiQueue() {
  while (apiQueue.length > 0) {
    const item = apiQueue.shift();
    item.reject(new Error("Canceled by new search"));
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
    const item = { url, resolve, reject, retries: 0 };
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
      try {
        const res = await fetch(url);
        // レート制限(429)の場合はリトライ
        if (res.status === 429) {
          apiQueue.unshift(item);
          await new Promise(r => setTimeout(r, 1200));
          continue;
        }
        // 404 (Not Found) の場合は検索結果0件として正常に空データを返す
        if (res.status === 404) {
          resolve({ data: [], has_more: false });
          continue;
        }
        if (!res.ok) throw new Error(`API Error: ${res.status}`);
        const data = await res.json();
        resolve(data);
      } catch (e) {
        // ネットワーク一時エラーの場合は最大2回リトライ
        if (item.retries < 2 && e.message !== "Canceled by new search") {
          item.retries++;
          apiQueue.unshift(item);
          await new Promise(r => setTimeout(r, 800));
          continue;
        }
        reject(e);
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
 * Scryfallクエリを実行し、最大MAX_PAGESまでページネーションを辿って全カードを取得する
 * @param {string} q
 * @returns {Promise<Array<Object>>}
 */
async function fetchCardsByQuery(q) {
  let url = `https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=name`;
  let cards = [];
  let pageCount = 0;
  while (url && pageCount < MAX_PAGES) {
    const data = await fetchScryfall(url, true);
    if (!data.data) break;
    cards = cards.concat(data.data);
    url = data.has_more ? data.next_page : null;
    pageCount++;
  }
  return cards;
}

// 検索ボタンクリック時の処理
ui.searchBtn.addEventListener("click", async () => {
  const query = ui.searchInput.value.trim();
  const match = document.querySelector('input[name="match"]:checked').value;
  if (!query) return;

  // 新しい検索を行うため、前の検索でキューに溜まっている未処理の他言語版リクエストを破棄
  clearApiQueue();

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

    if (match === "exact") {
      // 1. 完全一致構文 !"..." で検索（スペースや記号を含むカード名に対応）
      allCards = await fetchCardsByQuery(`!"${normalized}" lang:${lang}`);

      // 2. 0件の場合（「召喚：アニマ」などコロン等の記号を含みScryfallの完全一致インデックスが効かない場合）、
      // フレーズ検索で候補を取得し、クライアント側で完全一致判定を行う
      if (allCards.length === 0) {
        const candidates = await fetchCardsByQuery(`"${normalized}" lang:${lang}`);
        const normCompare = normalizeForCompare(normalized);
        allCards = candidates.filter(card => {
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
        });
      }
    } else {
      // 部分一致:
      // 1. コロンや記号がScryfallの構文エラーにならないようダブルクォーテーションで囲んでフレーズ検索
      allCards = await fetchCardsByQuery(`"${normalized}" lang:${lang}`);

      // 2. 0件かつスペース区切りが含まれる場合、各単語のAND検索にフォールバック
      if (allCards.length === 0 && /\s+/.test(normalized)) {
        const words = normalized.split(/\s+/).filter(Boolean);
        if (words.length > 1) {
          const wordsQ = words.map(w => `"${w}"`).join(' ') + ` lang:${lang}`;
          allCards = await fetchCardsByQuery(wordsQ);
        }
      }
    }

    ui.results.innerHTML = "";

    if (allCards.length === 0) {
      trackEvent("search_no_results", { search_term: query });
      ui.results.innerHTML = "<p class='search-message empty'>該当するカードが見つかりませんでした。</p>";
      return;
    }

    allCards.forEach(card => {
      addCardResult(card, normalized);
    });
  } catch (e) {
    if (e.message !== "Canceled by new search") {
      console.error("Search failed:", e);
      ui.results.innerHTML = "<p class='search-message error'>検索エラーが発生しました</p>";
    }
  }
});

// 検索結果のカード要素を作成し、DOMに追加する
function addCardResult(card, query = null) {
  const targets = [];

  // 両面カードの場合、クエリにヒットした面を個別に抽出してリスト化
  if (query && card.card_faces && card.card_faces.length > 1) {
    const normQ = normalizeForCompare(query);
    const matchedFaces = card.card_faces.filter(face => {
      const n = normalizeForCompare(face.name);
      const pn = normalizeForCompare(face.printed_name);
      return (n && n.includes(normQ)) || (pn && pn.includes(normQ));
    });

    if (matchedFaces.length > 0) {
      matchedFaces.forEach(face => {
        if (face.image_uris) {
          targets.push({
            imgUrl: face.image_uris.png || face.image_uris.normal,
            displayName: face.printed_name || face.name,
            faceIndex: card.card_faces.indexOf(face)
          });
        }
      });
    }
  }

  // 通常カード、または特定の面マッチがない場合のフォールバック
  if (targets.length === 0) {
    const imgUrl = getCardImageUrl(card, query);
    if (imgUrl) {
      targets.push({
        imgUrl: imgUrl,
        displayName: card.printed_name || card.name,
        faceIndex: -1
      });
    }
  }

  targets.forEach(target => {
    const el = createSearchResultCard(target, card);
    ui.results.appendChild(el);
    setupLanguageButtons(el, card, target);
  });
}

// 検索結果カードのDOM要素を作成
function createSearchResultCard(target, card) {
  const engName = card.name.split(" // ")[0];
  const gathererUrl = `https://gatherer.wizards.com/Pages/Search/Default.aspx?name=+[%22${encodeURIComponent(engName)}%22]`;

  const template = document.getElementById("search-result-template");
  const clone = template.content.cloneNode(true);
  const el = clone.querySelector(".card-item");

  const img = el.querySelector(".card-img");
  img.src = target.imgUrl;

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

  // 画像本来のサイズを取得し、オーバーレイに表示
  img.onload = () => {
    el.dataset.w = img.naturalWidth;
    el.dataset.h = img.naturalHeight;
    el.querySelector(".size").textContent = `${img.naturalWidth}×${img.naturalHeight}px`;
  };

  // ドロップ先に渡すデータ。言語切り替え後のURLに対応するため img.src を使用
  el.addEventListener("dragstart", (e) => {
    e.dataTransfer.setData("application/json", JSON.stringify({
      url: img.src, w: el.dataset.w, h: el.dataset.h
    }));
  });

  return el;
}

// 他言語版の取得と言語切り替えボタンの設定
function setupLanguageButtons(el, card, target) {
  // そのカード（同セット・同コレクター番号）の他言語版のみをピンポイントで検索（高速・1リクエストで完結）
  const cacheKey = `${card.set}_${card.collector_number}`;
  const printsUri = `https://api.scryfall.com/cards/search?q=set:${encodeURIComponent(card.set)}+cn:%22${encodeURIComponent(card.collector_number)}%22+lang:any&unique=prints`;

  const fetchPromise = printsCache.has(cacheKey)
    ? Promise.resolve(printsCache.get(cacheKey))
    : fetchScryfall(printsUri).then(data => {
        const printCards = (data && data.data) ? data.data : [];
        printsCache.set(cacheKey, printCards);
        return printCards;
      });

  fetchPromise.then(printCards => {
    const langs = {};
    printCards.forEach(p => {
      let pUrl = null;
      let pName = p.name;
      if (target.faceIndex >= 0 && p.card_faces && p.card_faces[target.faceIndex]) {
        const f = p.card_faces[target.faceIndex];
        if (f.image_uris) pUrl = f.image_uris.png || f.image_uris.normal;
        pName = f.printed_name || f.name;
      } else {
        pUrl = getCardImageUrl(p); // 通常カード
        pName = p.printed_name || p.name;
      }

      if (pUrl) langs[p.lang] = { url: pUrl, name: pName };
    });
    renderLangButtons(el, langs, card.lang || "en", target);
  }).catch(err => console.warn("他言語版の取得に失敗:", err));
}

// Scryfallのページネーションを処理して全データを取得する
async function fetchAllPrints(url) {
  let all = [];
  let next = url;
  let pageCount = 0;
  while (next && pageCount < MAX_PAGES) {
    const data = await fetchScryfall(next);
    if (!data.data) break;
    all = all.concat(data.data);
    next = data.has_more ? data.next_page : null;
    pageCount++;
  }
  return all;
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

  keys.forEach(lang => {
    const btn = document.createElement("button");
    btn.className = "langBtn";
    btn.textContent = flagMap[lang] || lang.toUpperCase();
    btn.dataset.lang = lang;
    
    // ボタンクリック時にカード自体のドラッグが始まらないようにする
    btn.addEventListener("mousedown", (e) => e.stopPropagation());
    btn.onclick = (e) => {
      e.stopPropagation();
      const item = langs[lang];
      if (!item) return;

      const cardImg = el.querySelector(".card-img");
      if (!cardImg) return;

      // すでに同じ言語かつ同じURLが表示されている場合はスキップ
      if (currentLang === lang && cardImg.src === item.url) return;

      trackEvent("change_card_language", { target_lang: lang });

      currentLang = lang;
      updateHighlight(true);

      // ロード中エフェクトをカードに付与
      el.classList.add("is-loading");

      const startTime = Date.now();
      const MIN_LOADING_TIME = 200; // チラつき防止およびエフェクト視認のための最小表示時間(ms)

      // 連続切り替え時の競合防止用ID
      const loadId = (cardImg._loadId = (cardImg._loadId || 0) + 1);

      const onComplete = () => {
        if (cardImg._loadId !== loadId) return;

        const elapsed = Date.now() - startTime;
        const remaining = Math.max(0, MIN_LOADING_TIME - elapsed);

        setTimeout(() => {
          if (cardImg._loadId !== loadId) return;
          el.classList.remove("is-loading");

          // 読み込み完了後に画像本来のサイズを取得・更新
          if (cardImg.naturalWidth && cardImg.naturalHeight) {
            el.dataset.w = cardImg.naturalWidth;
            el.dataset.h = cardImg.naturalHeight;
            const sizeEl = el.querySelector(".size");
            if (sizeEl) {
              sizeEl.textContent = `${cardImg.naturalWidth}×${cardImg.naturalHeight}px`;
            }
          }
        }, remaining);
      };

      cardImg.addEventListener("load", onComplete, { once: true });
      cardImg.addEventListener("error", () => {
        if (cardImg._loadId !== loadId) return;
        console.warn("カード画像の読み込みに失敗しました:", item.url);
        onComplete();
      }, { once: true });

      // 新しい画像URLを設定してロード開始
      cardImg.src = item.url;
      target.imgUrl = item.url;
      target.displayName = item.name;

      const nameEl = el.querySelector(".name");
      if (nameEl) {
        nameEl.textContent = item.name;
        nameEl.title = item.name;
      }
    };
    langArea.appendChild(btn);
  });
  
  updateHighlight(false);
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
  if (json && !e.dataTransfer.getData("text/reorder-idx")) {
    const { url, w, h } = JSON.parse(json);
    const cardW = Number(w) || 488;
    const cardH = Number(h) || 680;
    const cardRatio = cardH / cardW;
    if (!baseImageSize) baseImageSize = { w: cardW, h: cardH };
    droppedCards.push({ url, rotation: 0, w: cardW, h: cardH, ratio: cardRatio });
    trackEvent("add_card", { total_cards: droppedCards.length, method: "drop_canvas" });
    renderDropPreview();
    updateSizeInfo();
  }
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
async function handleFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;

    try {
      const rawUrl = await readFileAsDataURL(file);
      const processedUrl = await processRoundCorners(rawUrl);
      const img = await loadImage(processedUrl);

      const cardW = img.naturalWidth || 488;
      const cardH = img.naturalHeight || 680;
      const cardRatio = cardH / cardW;
      if (!baseImageSize) baseImageSize = { w: cardW, h: cardH };
      
      droppedCards.push({ url: processedUrl, rotation: 0, w: cardW, h: cardH, ratio: cardRatio });
    } catch (err) {
      console.error("画像の読み込みに失敗しました:", err);
    }
  }
  trackEvent("upload_image", { file_count: files.length, total_cards: droppedCards.length });
  renderDropPreview();
  updateSizeInfo();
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
  if (droppedCards.length === 0 || !baseImageSize) {
    return null;
  }

  const columns = parseInt(ui.settings.columns.value) || 1;
  const cardWidth = parseInt(ui.settings.cardWidth.value) || 200;
  const gap = parseInt(ui.settings.gap.value) || 0;
  const userTotalWidth = parseInt(ui.settings.totalWidth.value) || 0;
  const align = ui.settings.align.value;
  const defaultRatio = baseImageSize ? baseImageSize.h / baseImageSize.w : 1.4;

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
      const cardRatio = card.ratio || defaultRatio;
      const isRotated = (card.rotation / 90) % 2 !== 0;
      const w = Math.round(isRotated ? cardWidth * cardRatio : cardWidth);
      const h = Math.round(isRotated ? cardWidth : cardWidth * cardRatio);
      rowW += w;
      rowH = Math.max(rowH, h);
      return { w, h, rotation: card.rotation, url: card.url, ratio: cardRatio };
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
    baseImageSize = null;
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

    const fromIdxStr = e.dataTransfer.getData("text/reorder-idx");
    if (fromIdxStr !== "") {
      const fromIdx = parseInt(fromIdxStr);
      if (fromIdx !== idx) {
        const [item] = droppedCards.splice(fromIdx, 1);
        // 前から後ろへ移動する場合、削除によってインデックスがずれるのを補正
        if (fromIdx < insertAt) insertAt--;
        droppedCards.splice(insertAt, 0, item);
        trackEvent("reorder_cards");
        renderDropPreview(); updateSizeInfo();
      }
    } else {
      // 新規ドロップ
      const json = e.dataTransfer.getData("application/json");
      if (json) {
        const { url, w, h } = JSON.parse(json);
        const cardW = Number(w) || 488;
        const cardH = Number(h) || 680;
        const cardRatio = cardH / cardW;
        if (!baseImageSize) baseImageSize = { w: cardW, h: cardH };
        droppedCards.splice(insertAt, 0, { url, rotation: 0, w: cardW, h: cardH, ratio: cardRatio });
        trackEvent("add_card", { total_cards: droppedCards.length, method: "drop_between" });
        renderDropPreview(); updateSizeInfo();
      }
    }
  });
  card.addEventListener("dragend", () => card.classList.remove("dragging"));
  
  // ボタンイベント設定
  card.querySelector(".remove-btn").onclick = (e) => {
    e.stopPropagation();
    droppedCards.splice(idx, 1);
    if (droppedCards.length === 0) {
      baseImageSize = null;
    }
    trackEvent("remove_card", { remaining_cards: droppedCards.length });
    renderDropPreview(); updateSizeInfo();
  };

  const currentCardData = droppedCards[idx];
  card.querySelector(".rotate-l").onclick = (e) => {
    e.stopPropagation();
    currentCardData.rotation = (currentCardData.rotation - 90 + 360) % 360;
    trackEvent("rotate_card", { direction: "left", rotation: currentCardData.rotation });
    renderDropPreview(); updateSizeInfo();
  };
  card.querySelector(".rotate-r").onclick = (e) => {
    e.stopPropagation();
    currentCardData.rotation = (currentCardData.rotation + 90) % 360;
    trackEvent("rotate_card", { direction: "right", rotation: currentCardData.rotation });
    renderDropPreview(); updateSizeInfo();
  };

  return card;
}

// 最終的な画像を生成してダウンロードする
ui.generateBtn.addEventListener("click", async () => {
  const layout = calculateLayout();
  if (!layout) return;

  const { rows, totalHeight, finalCanvasWidth, settings } = layout;
  const { gap, align } = settings;

  // ローディング表示：ボタンを無効化して進捗を表示
  ui.generateBtn.disabled = true;
  const originalText = ui.generateBtn.textContent;
  ui.generateBtn.textContent = "生成中...";

  try {
    // 高解像度画像を並列取得（高速化）
    const imgs = await Promise.all(
      droppedCards.map(c => loadImage(c.url).catch(e => {
        console.warn("画像のロードをスキップ:", c.url, e);
        return null;
      }))
    );
  
    // Canvasの作成
    const canvas = document.createElement("canvas");
    canvas.width = finalCanvasWidth;
    canvas.height = totalHeight;
    const ctx = canvas.getContext("2d");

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

  // 画像のダウンロード
  const link = document.createElement("a");
  link.download = `MTG-Tile_${new Date().toISOString().slice(0,10)}_${Date.now()}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();

  trackEvent("generate_image", {
    card_count: droppedCards.length,
    columns: settings.columns,
    canvas_width: finalCanvasWidth,
    canvas_height: totalHeight
  });

  } finally {
    // ローディング表示を解除
    ui.generateBtn.disabled = false;
    ui.generateBtn.textContent = originalText;
  }
});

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
  baseImageSize = null;
  trackEvent("clear_canvas");
  renderDropPreview();
  updateSizeInfo();
});


// 出力予定サイズの情報を更新して表示する
function updateSizeInfo() {
  const layout = calculateLayout();
  if (!layout) {
    ui.sizeInfo.textContent = "出力予定: ―";
    return;
  }
  ui.sizeInfo.textContent = `出力予定: ${layout.finalCanvasWidth} × ${layout.totalHeight}px`;
}

// 設定入力欄の変更イベントリスナー
["columns", "cardWidth", "gap", "totalWidth", "align"].forEach(id => {
  document.getElementById(id).addEventListener("input", () => {
    renderDropPreview(); updateSizeInfo();
  });
});

// インフォメーションモーダルの制御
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

