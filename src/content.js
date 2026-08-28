// 나무위키 분류 페이지의 문서 섹션에 랜덤 이동 버튼을 붙인다.
//
// 라벨은 항상 단순하게 두고, 내부적으로 현재 페이지/partial/전체 풀 중
// 준비된 가장 넓은 풀을 사용한다. 전체 풀은 cfrom 링크를 따라 백그라운드에서
// 천천히 모은 뒤 chrome.storage.local에 저장한다.
//
// the seed 엔진의 클래스명은 빌드마다 바뀌므로 구조적 특징만 사용한다.

const BUTTON_ATTR = 'data-namu-random';
const DOC_SECTION_ID = 'category-문서';
const DOC_SECTION_HEADING = '분류에 속하는 문서';
const CACHE_PREFIX = 'namuRandom:categoryPool:';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5;
const MIN_PAGE_DELAY_MS = 700;
const MAX_PAGE_DELAY_MS = 1200;
const COLLECT_RETRY_COOLDOWN_MS = 60 * 1000;
const PAGE_LOAD_TIMEOUT_MS = 15 * 1000;

const memoryPools = new Map();
const collectionRetryAfter = new Map();
let activeCategoryKey = null;
let activeCollection = null;
let started = false;
let collectorFrame = null;

function debug(...args) {
  if (localStorage.getItem('namuRandomDebug') === '1') {
    console.info('[namu-random]', ...args);
  }
}

function bypassStoredCache() {
  return localStorage.getItem('namuRandomBypassCache') === '1';
}

function isCategoryPage() {
  try {
    return decodeURIComponent(location.pathname).startsWith('/w/분류:');
  } catch {
    return false;
  }
}

function sections(root = document) {
  const grouped = new Map();

  for (const anchor of root.querySelectorAll('li > a[href^="/w/"]')) {
    if (anchor.children.length > 0) continue;
    const container = anchor.closest('ul')?.parentElement?.parentElement;
    if (!container) continue;
    if (!grouped.has(container)) grouped.set(container, []);
    grouped.get(container).push(anchor);
  }
  return grouped;
}

function documentSection(root = document) {
  const byId = root.getElementById?.(DOC_SECTION_ID);
  if (byId) {
    return {
      container: byId,
      anchors: memberAnchors(byId),
      heading: byId.querySelector('h2'),
    };
  }

  let fallback = null;
  let fallbackScore = 0;

  for (const [container, anchors] of sections(root)) {
    const heading = container.parentElement?.previousElementSibling;
    if (heading?.textContent?.includes(DOC_SECTION_HEADING)) return { container, anchors, heading };

    const plain = anchors.filter((a) => !/^(분류|틀|파일|사용자):/.test(anchorTitle(a))).length;
    if (plain > fallbackScore) {
      fallbackScore = plain;
      fallback = { container, anchors, heading };
    }
  }
  return fallback;
}

function sectionTotal(section) {
  const text = `${section.container.textContent || ''} ${section.container.parentElement?.textContent || ''}`;
  const match = text.match(/전체\s*([\d,]+)\s*개/);
  return match ? Number(match[1].replace(/,/g, '')) : null;
}

function anchorTitle(anchor) {
  return (anchor.getAttribute('title') || anchor.textContent || '').trim();
}

function memberAnchors(container) {
  return [...container.querySelectorAll('li > a[href^="/w/"]')]
    .filter((anchor) => anchor.children.length === 0)
    .filter((anchor) => !anchor.closest(`[${BUTTON_ATTR}]`));
}

function memberFromAnchor(anchor, baseUrl = location.href) {
  const rawHref = anchor.getAttribute('href');
  const title = anchorTitle(anchor);
  if (!rawHref || !title) return null;

  return {
    href: new URL(rawHref, baseUrl).href,
    title,
  };
}

function membersFromSection(section, baseUrl = location.href) {
  return section.anchors
    .map((anchor) => memberFromAnchor(anchor, baseUrl))
    .filter(Boolean);
}

function normalizedCategoryUrl(url = location.href) {
  const normalized = new URL(url, location.href);
  normalized.hash = '';
  normalized.search = '?namespace=문서';
  return normalized.href;
}

function categoryCacheKey(url = location.href) {
  return `${CACHE_PREFIX}${normalizedCategoryUrl(url)}`;
}

function isFreshCache(entry) {
  return Boolean(
    entry
      && entry.status === 'full'
      && Array.isArray(entry.members)
      && entry.members.length > 0
      && Date.now() - entry.collectedAt < CACHE_TTL_MS,
  );
}

function storageAvailable() {
  return Boolean(globalThis.chrome?.storage?.local);
}

async function readStoredPool(key) {
  if (!storageAvailable() || bypassStoredCache()) return null;

  try {
    const result = await chrome.storage.local.get(key);
    return isFreshCache(result[key]) ? result[key] : null;
  } catch {
    return null;
  }
}

async function writeStoredPool(key, entry) {
  if (!storageAvailable()) return;

  await pruneStoredPools({ maxEntries: MAX_CACHE_ENTRIES - 1, preserveKey: key });

  try {
    await chrome.storage.local.set({ [key]: entry });
    await pruneStoredPools();
  } catch (error) {
    debug('storage write failed, retrying after prune', { key, error });
    try {
      await pruneStoredPools({ maxEntries: Math.max(0, MAX_CACHE_ENTRIES - 5), preserveKey: key });
      await chrome.storage.local.set({ [key]: entry });
    } catch (retryError) {
      debug('storage write failed', { key, error: retryError });
    }
  }
}

async function pruneStoredPools({ maxEntries = MAX_CACHE_ENTRIES, preserveKey = null } = {}) {
  if (!storageAvailable()) return;

  try {
    const all = await chrome.storage.local.get(null);
    const pools = Object.entries(all)
      .filter(([key]) => key.startsWith(CACHE_PREFIX))
      .map(([key, value]) => ({ key, value }))
      .sort((a, b) => (b.value?.collectedAt || 0) - (a.value?.collectedAt || 0));

    const expired = pools
      .filter(({ value }) => !isFreshCache(value))
      .map(({ key }) => key);
    const overflow = pools
      .filter(({ key }) => key !== preserveKey)
      .filter(({ value }) => isFreshCache(value))
      .slice(maxEntries)
      .map(({ key }) => key);
    const removable = [...new Set([...expired, ...overflow])];

    if (removable.length) await chrome.storage.local.remove(removable);
  } catch {
    // 캐시 정리는 best effort.
  }
}

function currentPageMembers() {
  const section = documentSection();
  return section ? membersFromSection(section, location.href) : [];
}

function seedCurrentPagePool(key, section) {
  const current = membersFromSection(section, location.href);
  const existing = memoryPools.get(key);
  if (existing?.members?.length >= current.length) return;

  memoryPools.set(key, {
    status: 'page',
    collectedAt: Date.now(),
    total: sectionTotal(section),
    members: current,
  });
  debug('seed page pool', { count: current.length, key });
}

function bestMembers() {
  if (isCategoryPage()) {
    const pool = memoryPools.get(categoryCacheKey());
    if (pool?.members?.length) return pool.members;
  }
  return currentPageMembers();
}

function randomMember(members) {
  return members[Math.floor(Math.random() * members.length)];
}

function goToMember(member) {
  window.open(member.href, '_blank', 'noopener');
}

function makeButton() {
  const button = document.createElement('button');
  button.setAttribute(BUTTON_ATTR, '');
  button.className = 'namu-random-button';
  button.type = 'button';

  button.addEventListener('click', () => {
    const pool = bestMembers();
    if (!pool.length) return;
    goToMember(randomMember(pool));
  });

  return button;
}

function findNextUrl(section, baseUrl) {
  const next = [...section.container.querySelectorAll('a[href*="cfrom="]')]
    .find((anchor) => anchor.textContent?.includes('다음'));
  const href = next?.getAttribute('href');
  return href ? new URL(href, baseUrl).href : null;
}

function ensureCollectorFrame() {
  if (collectorFrame?.isConnected) return collectorFrame;

  collectorFrame = document.createElement('iframe');
  collectorFrame.setAttribute('aria-hidden', 'true');
  collectorFrame.tabIndex = -1;
  Object.assign(collectorFrame.style, {
    position: 'fixed',
    width: '1px',
    height: '1px',
    left: '-9999px',
    top: '-9999px',
    border: '0',
    opacity: '0',
    pointerEvents: 'none',
  });
  document.body.appendChild(collectorFrame);
  return collectorFrame;
}

function loadDocument(url, signal) {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));

  debug('load iframe', url);
  const frame = ensureCollectorFrame();

  return new Promise((resolve, reject) => {
    let settled = false;
    let readyCheck = null;

    function finish(callback, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(readyCheck);
      frame.removeEventListener('load', onLoad);
      signal.removeEventListener('abort', onAbort);
      callback(value);
    }

    function onAbort() {
      frame.src = 'about:blank';
      finish(reject, new DOMException('Aborted', 'AbortError'));
    }

    function onLoad() {
      let page = null;
      try {
        page = frame.contentDocument;
      } catch (error) {
        finish(reject, error);
        return;
      }

      if (!page || page.location.href === 'about:blank') return;

      debug('loaded iframe shell', {
        length: page.documentElement?.outerHTML?.length || 0,
        title: page.title,
        hasDocumentSection: Boolean(page.getElementById?.(DOC_SECTION_ID)),
      });

      clearInterval(readyCheck);
      readyCheck = setInterval(() => {
        let current = null;
        try {
          current = frame.contentDocument;
        } catch (error) {
          finish(reject, error);
          return;
        }

        const section = current ? documentSection(current) : null;
        if (!section || section.anchors.length === 0) return;

        debug('loaded document ready', {
          length: current.documentElement?.outerHTML?.length || 0,
          title: current.title,
          members: section.anchors.length,
          hasDocumentSection: Boolean(current.getElementById?.(DOC_SECTION_ID)),
        });
        finish(resolve, current);
      }, 100);
    }

    const timeout = setTimeout(() => {
      finish(reject, new Error(`Timed out loading category page: ${url}`));
    }, PAGE_LOAD_TIMEOUT_MS);

    signal.addEventListener('abort', onAbort, { once: true });
    frame.addEventListener('load', onLoad);
    frame.src = url;
  });
}

function delayWithJitter(signal) {
  const delay = MIN_PAGE_DELAY_MS + Math.floor(Math.random() * (MAX_PAGE_DELAY_MS - MIN_PAGE_DELAY_MS + 1));

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, delay);
    signal.addEventListener('abort', () => {
      clearTimeout(timeout);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

async function collectCategoryPool(key, startUrl, signal) {
  const seenPages = new Set();
  const byHref = new Map();
  let nextUrl = startUrl;
  let total = null;

  while (nextUrl && !seenPages.has(nextUrl)) {
    signal.throwIfAborted?.();
    seenPages.add(nextUrl);

    const page = await loadDocument(nextUrl, signal);
    const section = documentSection(page);
    if (!section || section.anchors.length === 0) {
      debug('loaded section not found', {
        url: nextUrl,
        title: page.title,
        hasDocumentSection: Boolean(page.getElementById?.(DOC_SECTION_ID)),
      });
      break;
    }

    total = sectionTotal(section) ?? total;
    for (const member of membersFromSection(section, nextUrl)) {
      byHref.set(member.href, member);
    }

    const next = findNextUrl(section, nextUrl);
    debug('collected page', {
      url: nextUrl,
      pageMembers: section.anchors.length,
      collected: byHref.size,
      total,
      hasNext: Boolean(next),
    });

    memoryPools.set(key, {
      status: 'partial',
      collectedAt: Date.now(),
      total,
      members: [...byHref.values()],
    });

    nextUrl = next;
    if (nextUrl) await delayWithJitter(signal);
  }

  const members = [...byHref.values()];
  if (!members.length) return null;

  const entry = {
    status: 'full',
    collectedAt: Date.now(),
    total: total ?? members.length,
    members,
  };

  memoryPools.set(key, entry);
  await writeStoredPool(key, entry);
  return entry;
}

function startBackgroundCollection() {
  const key = categoryCacheKey();
  if (activeCategoryKey !== key) {
    debug('category changed', { key });
    activeCollection?.controller.abort();
    activeCategoryKey = key;
    activeCollection = null;
  }

  if (memoryPools.get(key)?.status === 'full') {
    debug('skip collection: memory cache hit', { key });
    return;
  }
  if ((collectionRetryAfter.get(key) || 0) > Date.now()) {
    debug('skip collection: retry cooldown', { key });
    return;
  }
  if (activeCollection?.key === key) {
    debug('skip collection: already running', { key });
    return;
  }

  const controller = new AbortController();
  activeCollection = { key, controller };
  debug('start collection', { key });

  void (async () => {
    const stored = await readStoredPool(key);
    if (controller.signal.aborted) return;

    if (stored) {
      memoryPools.set(key, stored);
      debug('storage cache hit', { count: stored.members.length, key });
      return;
    }

    const entry = await collectCategoryPool(key, normalizedCategoryUrl(), controller.signal);
    if (!entry) {
      collectionRetryAfter.set(key, Date.now() + COLLECT_RETRY_COOLDOWN_MS);
      debug('collection ended without members', { key });
      return;
    }

    collectionRetryAfter.delete(key);
    debug('collection complete', { count: entry.members.length, total: entry.total, key });
  })().catch((error) => {
    // 실패해도 버튼은 현재 페이지/partial 풀로 계속 동작한다.
    collectionRetryAfter.set(key, Date.now() + COLLECT_RETRY_COOLDOWN_MS);
    debug('collection failed', { key, error });
  }).finally(() => {
    if (activeCollection?.key === key) {
      removeCollectorFrame();
      activeCollection = null;
    }
  });
}

function removeButtons() {
  for (const button of document.querySelectorAll(`[${BUTTON_ATTR}]`)) button.remove();
}

function removeCollectorFrame() {
  collectorFrame?.remove();
  collectorFrame = null;
}

function attach() {
  if (!isCategoryPage()) {
    removeButtons();
    activeCollection?.controller.abort();
    removeCollectorFrame();
    activeCategoryKey = null;
    activeCollection = null;
    return;
  }

  const section = documentSection();
  if (!section || section.anchors.length === 0) {
    debug('document section not found');
    return;
  }

  const key = categoryCacheKey();
  seedCurrentPagePool(key, section);
  startBackgroundCollection();

  const host = section.heading ?? section.container.previousElementSibling;
  if (!host) return;

  const button = host.querySelector(`[${BUTTON_ATTR}]`) ?? host.appendChild(makeButton());
  const title = '분류 문서 중 하나를 새 탭으로 열기';
  if (button.textContent !== '🎲 랜덤') button.textContent = '🎲 랜덤';
  if (button.title !== title) button.title = title;
}

function start() {
  if (started) return;
  started = true;

  if (!document.body) {
    started = false;
    setTimeout(start, 50);
    return;
  }

  attach();

  let scheduled = null;
  new MutationObserver(() => {
    clearTimeout(scheduled);
    scheduled = setTimeout(attach, 150);
  }).observe(document.body, { childList: true, subtree: true });
}

start();
