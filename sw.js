// Offline support. Network first (so updates arrive), the cached copy when offline.
// It caches only the app's own files; it never sees or sends what people save, which stays in localStorage.
// The cache name comes from the scope, so two apps on one origin never clear each other's cache.
const VERSION = 'v1'
const PREFIX = `shell:${self.registration.scope}:`
const CACHE = PREFIX + VERSION
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg']
const BOOT_LINK = /\brel=["']?(?:stylesheet|modulepreload)\b/i
// Match a cached file by its URL alone. Servers may send Vary: Origin, and the page's crossorigin script and
// style requests carry an Origin header that the worker's own fetches don't; for this origin's own static
// files that difference never changes the content.
const SAME_FILE = { ignoreVary: true }
const inScope = (url) => url.origin === self.location.origin && url.href.startsWith(self.registration.scope)

/** The same-scope script and stylesheet URLs a built page loads. Builds hash these names, so no fixed list can hold them. */
function bootFiles(html, pageUrl) {
  const urls = [...html.matchAll(/<(script|link)\b[^>]*>/gi)].flatMap(([tag, name]) => {
    const isScript = name.toLowerCase() === 'script'
    if (!isScript && !BOOT_LINK.test(tag)) return []
    const value = tag.match(isScript ? /\ssrc=["']?([^"'\s>]+)/i : /\shref=["']?([^"'\s>]+)/i)?.[1]
    return value ? [new URL(value, pageUrl)] : []
  })
  return [...new Set(urls.filter(inScope).map((url) => url.href))]
}

// url("…"), url('…') or url(…), not part of a longer name such as --bg-url(…).
const STYLE_URL = /(?<![\w-])url\(\s*(?:"([^"]+)"|'([^']+)'|([^'"\s)]+))\s*\)/gi
const CSS_COMMENT = /\/\*[\s\S]*?\*\//g

/** The url, or null when the stylesheet holds one that does not parse. */
function parseUrl(value, base) {
  try {
    return new URL(value, base)
  } catch {
    return null
  }
}

/** The same-scope files (fonts, images) a stylesheet loads. Builds hash these names too, and a first visit loads them before the worker exists. */
function styleFiles(css, sheetUrl) {
  const urls = [...css.replace(CSS_COMMENT, '').matchAll(STYLE_URL)].flatMap(([, double, single, bare]) => {
    const value = (double ?? single ?? bare).trim()
    if (/^data:/i.test(value)) return []
    const url = parseUrl(value, sheetUrl)
    if (!url) return []
    url.hash = ''
    return [url]
  })
  return [...new Set(urls.filter(inScope).map((url) => url.href))]
}

const isStyle = (href) => new URL(href).pathname.endsWith('.css')

/** The boot files plus whatever the boot stylesheets kept in `cache` load. */
async function withStyleFiles(cache, boot) {
  const loaded = await Promise.all(
    boot.filter(isStyle).map(async (href) => {
      const sheet = await cache.match(href, SAME_FILE)
      return sheet ? styleFiles(await sheet.text(), href) : []
    }),
  )
  return [...new Set([...boot, ...loaded.flat()])]
}

/** Fetches into `cache` the files in `urls` it doesn't hold yet; returns the ones it fetched. */
async function addMissing(cache, urls) {
  const held = await Promise.all(urls.map((url) => cache.match(url, SAME_FILE)))
  const missing = urls.filter((_, i) => !held[i])
  await cache.addAll(missing)
  return missing
}

// The app page, under both names a launch asks for it by. A static host serves the same file for each.
const PAGES = ['./', './index.html'].map((page) => new URL(page, self.registration.scope).href)
const PAGE_URL = PAGES[1]

function isPage(url) {
  const { origin, pathname } = new URL(url)
  return PAGES.includes(origin + pathname)
}

/** The boot files the cached copies of the app page load, with the fonts and images their stylesheets load. */
async function cachedBootFiles(cache) {
  const pages = (await Promise.all(PAGES.map((page) => cache.match(page, SAME_FILE)))).filter(Boolean)
  const texts = await Promise.all(pages.map((page) => page.text()))
  return new Set(await withStyleFiles(cache, [...new Set(texts.flatMap((html) => bootFiles(html, PAGE_URL)))]))
}

// The cache name never changes, so each deploy's hashed script and styles would pile up. Once the new page and
// its files are cached, drop what only the page it replaced loaded. Only those: icons and other files stay.
async function dropReplaced(cache, before, boot) {
  // Copies the page's own crossorigin requests stored carry Vary: Origin, so a plain delete would miss them.
  await Promise.all([...before].filter((url) => !boot.includes(url)).map((url) => cache.delete(url, SAME_FILE)))
}

// On a first visit the page's script and styles finish loading before this worker exists, so they never pass
// through it. Fetch them here too, or the next offline launch gets the page without its script: a blank screen.
// Everything is fetched into a staging cache first and copied in with the page last, so an install that fails
// partway leaves the live cache (which the current worker still serves from) exactly as it was.
async function precache() {
  const staging = PREFIX + 'install'
  const fresh = await caches.open(staging)
  try {
    await fresh.addAll(SHELL)
    const page = await fresh.match('./index.html', SAME_FILE)
    const pageFiles = page ? bootFiles(await page.text(), PAGE_URL) : []
    await fresh.addAll(pageFiles)
    const boot = await withStyleFiles(fresh, pageFiles)
    await addMissing(fresh, boot)
    const cache = await caches.open(CACHE)
    const before = await cachedBootFiles(cache)
    const others = SHELL.filter((url) => !isPage(new URL(url, self.registration.scope).href))
    for (const url of [...boot, ...others, ...PAGES]) {
      const copy = await fresh.match(url, SAME_FILE)
      if (copy) await cache.put(url, copy)
    }
    await dropReplaced(cache, before, boot)
  } finally {
    await caches.delete(staging)
  }
}

// The copy is built from decoded text, so the compressed length and encoding no longer describe its body.
const DECODED = new Set(['content-encoding', 'content-length'])
function textHeaders(headers) {
  return [...headers].filter(([name]) => !DECODED.has(name.toLowerCase()))
}

// A fresh page from the network. Its files are cached before the page is, so the cached page never names a file
// the cache lacks; if they can't be fetched, the old page and its files stay for the next offline launch.
async function keepPage(response) {
  const cache = await caches.open(CACHE)
  const html = await response.text()
  const pageFiles = bootFiles(html, PAGE_URL)
  const added = await addMissing(cache, pageFiles)
  let boot
  try {
    boot = await withStyleFiles(cache, pageFiles)
    await addMissing(cache, boot)
  } catch (error) {
    // The page stays the old one, so nothing would ever name these files again: take them back out. Another
    // navigation may have committed a page that uses them in the meantime, so keep whatever the live page loads.
    const live = await cachedBootFiles(cache)
    await Promise.all(added.filter((url) => !live.has(url)).map((url) => cache.delete(url, SAME_FILE)))
    throw error
  }
  const before = await cachedBootFiles(cache)
  const init = { status: response.status, statusText: response.statusText, headers: textHeaders(response.headers) }
  await Promise.all(PAGES.map((page) => cache.put(page, new Response(html, init))))
  await dropReplaced(cache, before, boot)
}

// Page updates run one at a time. Two navigations at once could otherwise interleave: one rolls back files the
// other is about to commit, and the new page goes live without them.
let pageUpdate = Promise.resolve()
function keepPageInTurn(response) {
  const run = pageUpdate.then(() => keepPage(response))
  pageUpdate = run.catch(() => undefined)
  return run
}

async function keepFile(request, response) {
  const cache = await caches.open(CACHE)
  await cache.put(request, response)
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache())
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith(PREFIX) && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

// Offline: this app's own cached copy. A page it never saw gets the app page (the app routes by hash);
// any other file gets a network error, never HTML in place of a script or an image.
async function offline(request) {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(request, SAME_FILE)
  if (cached) return cached
  if (request.mode === 'navigate') return (await cache.match('./index.html', SAME_FILE)) ?? Response.error()
  return Response.error()
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET' || !inScope(new URL(request.url))) return
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.status === 200 && response.type !== 'opaque') {
          const copy = response.clone()
          // A full cache only means no offline copy this time; the page still gets the fresh response.
          event.waitUntil((isPage(request.url) ? keepPageInTurn(copy) : keepFile(request, copy)).catch(() => undefined))
        }
        return response
      })
      .catch(() => offline(request)),
  )
})
