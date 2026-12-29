import puppeteer from "@cloudflare/puppeteer"
import { list, regexMerge } from "./support"
import throttle from "./throttle.browser.js"
import { convert, prepare, record } from "./video"
import { allowed, cue, picture, poster, preview, YOUTUBE_HOSTS, youtube } from "./youtube"

const BROWSER_CACHE_TTL = 7 * 24 * 60 * 60
const BROWSER_IDLE_LIMIT = 10 * 60 * 1000
const BROWSER_KEEP_ALIVE = 5
const CONTENT_TYPES = { gif: "image/gif", jpg: "image/jpeg", mp4: "video/mp4", pdf: "application/pdf", png: "image/png", webp: "image/webp" }
const DEFAULT_DURATION = 5
const DEFAULT_FORMAT = "png"
const DEFAULT_WIDTH = 1280
const DEFAULT_HEIGHT = 720
const DEFAULT_QUALITY = 80
const DEFAULT_SCALE = 1
const ERROR_TTL = 5 * 60
// Pages rendering at once, beyond which requests wait their turn, so a burst of them can't starve the browser
const MAX_PAGES = 3
const NETWORK_IDLE_TIMEOUT = 5 * 1000
// The size of YouTube's previews, at which its own file is served as it is
const PREVIEW_WIDTH = 320
const PREVIEW_HEIGHT = 180
// How long a still's page must go without asking for an animation frame to count as drawn, and the longest to wait for it
const FRAMES_IDLE_TIME = 1000
const FRAMES_IDLE_TIMEOUT = 10 * 1000
// Old names for options, still understood
const ALIASES = { "color-scheme": "theme" }
const OPTIONS = {
  contrast: /^(more|less)$/,
  duration: /^([1-9]|[12][0-9]|30)s$/,
  effect: /^(crt|film|glitch|power|shine|vhs)$/,
  fps: /^([1-9]|[12][0-9]|30)$/,
  media: /^(print|screen)$/,
  motion: /^(reduce|no-preference)$/,
  quality: /^([1-9][0-9]?|100)$/,
  scroll: /^([\w-]+(?:;[\w-]+){0,19})$/,
  source: /^(video|thumbnail)$/,
  speed: /^([1-8])x$/,
  theme: /^(light|dark)$/,
  start: /^((?=\d)(?:\d+h)?(?:\d+m)?(?:\d+s)?)$/,
}
const STORAGE_TTL = 7 * 24 * 60 * 60
// Link previews, and warm-og getting them ready, which are what screenshots are made for. Anything else, mostly scrapers
// following og:image tags, is only given screenshots that already exist, so the browser isn't kept busy with ones no one sees
const RENDERERS =
  /warm-og|facebookexternalhit|Facebot|Twitterbot|WhatsApp|TelegramBot|Slackbot|Slack-ImgProxy|Discordbot|LinkedInBot|Mastodon|Bluesky|Cardyb|redditbot|Pinterest|SkypeUriPreview|Iframely|Embedly/i
const URL_PATTERN = regexMerge(
  /^(?<base>https:\/\/[\w./]+)\/screenshots?/,
  /(?:\/(?<width>[0-9]+)x(?<height>[0-9]+))?/,
  /(?:\/(?<options>[a-z-]+=[\w.;-]+(?:,[a-z-]+=[\w.;-]+)*))?/,
  /(?<path>\/.*?)/,
  /(?:@(?:(?<scale>[2-4])x|(?<resolution>180|240|360|480|720|1080|1440|2160)p|(?<uhd>4k)))?/,
  /(?:\.(?<format>(gif|jpg|mp4|pdf|png|webp)))?/,
  /(?<query>\?.*)?$/,
)
const VIDEO_FORMATS = ["gif", "mp4", "webp"]
const STILL_FORMATS = ["jpg", "pdf", "png"]
// Options only some formats use, which the others ignore rather than storing another copy that looks the same. GIFs have
// no quality setting, their size comes from the palette, PDFs are laid out for print while the rest are for screens, and
// stills reduce motion to catch the page settled while videos record it moving
const OPTION_FORMATS = {
  duration: VIDEO_FORMATS,
  effect: VIDEO_FORMATS,
  fps: VIDEO_FORMATS,
  "media=print": ["gif", "jpg", "mp4", "png", "webp"],
  "media=screen": ["pdf"],
  "motion=no-preference": STILL_FORMATS,
  "motion=reduce": VIDEO_FORMATS,
  quality: ["jpg", "mp4", "webp"],
  scroll: VIDEO_FORMATS,
  source: ["gif", "jpg", "mp4", "png", "webp"],
  speed: VIDEO_FORMATS,
}
// Options that change a page or where a video is recorded from, so mean nothing to YouTube's own thumbnails
const PAGE_OPTIONS = ["contrast", "media", "motion", "scroll", "start", "theme"]

// Timing out waiting for a page to settle just means capturing it as it is
function timedOut(error) {
  if (error.name !== "TimeoutError") {
    throw error
  }
}

// Connects to a browser of your own at BROWSER_URL, e.g. https://brave.example.com, rather than one from Browser
// Rendering. Put it behind Cloudflare Access: the CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET service token gets in
async function connectTo(env) {
  const headers = env.CF_ACCESS_CLIENT_ID ? { "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID, "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET } : {}
  // Access redirects to its login page when it won't let us in
  const version = await fetch(new URL("/json/version", env.BROWSER_URL), { headers, redirect: "manual" })

  if (!version.ok) {
    throw new Error(`${env.BROWSER_URL} answered ${version.status}`)
  }

  // The browser names its own address, which is only right on the machine it runs on
  const { webSocketDebuggerUrl } = await version.json()
  const response = await fetch(new URL(new URL(webSocketDebuggerUrl).pathname, env.BROWSER_URL), {
    headers: { ...headers, Upgrade: "websocket" },
  })
  const socket = response.webSocket

  if (!socket) {
    throw new Error(`${env.BROWSER_URL} refused the connection with ${response.status}`)
  }

  socket.accept()

  const transport = { send: (message) => socket.send(message), close: () => socket.close() }

  socket.addEventListener("message", ({ data }) => transport.onmessage?.(data))
  socket.addEventListener("close", () => transport.onclose?.())

  return await puppeteer.connect({ transport })
}
const YOUTUBE_ATTEMPTS = 3

const browserFor = (env) => env.BROWSER.get(env.BROWSER.idFromName("browser"))

function outputSize({ resolution, scale, uhd }) {
  // 4k is another name for 2160p, so both share one file
  if (uhd || resolution === "2160") {
    return "@4k"
  }

  if (resolution) {
    return `@${resolution}p`
  }

  return scale ? `@${scale}x` : ""
}

// The URL's parts, with options like duration=8s,scroll=2026;2025, or an error when any option is unknown or invalid
function settingsFor(url) {
  const settings = { ...url.match(URL_PATTERN).groups }

  for (const option of settings.options?.split(",") ?? []) {
    const [given, value] = option.split("=")
    const name = Object.hasOwn(ALIASES, given) ? ALIASES[given] : given

    if (!Object.hasOwn(OPTIONS, name)) {
      return { error: `Unknown option: ${given}` }
    }

    const match = value.match(OPTIONS[name])

    if (!match) {
      return { error: `Invalid ${given}: ${value}` }
    }

    if (name === "source" && !YOUTUBE_HOSTS.includes(splitPath(settings.path).host)) {
      return { error: `Invalid source: ${value} is only for YouTube videos` }
    }

    if ((OPTION_FORMATS[`${name}=${value}`] ?? OPTION_FORMATS[name])?.includes(settings.format ?? DEFAULT_FORMAT) ?? true) {
      settings[name] = match[1]
    }
  }

  if (settings.source === "thumbnail") {
    for (const name of PAGE_OPTIONS) {
      delete settings[name]
    }
  }

  return settings
}

// The site a path names first, like youtu.be in /youtu.be/<id>, and the path on it
function splitPath(path) {
  const [, host, rest = "/"] = path.match(/^\/([^/]*)(\/.*)?$/)

  return { host, rest }
}

// YouTube's own thumbnails are stored apart from recordings of the video
function cacheKey({
  base,
  contrast,
  duration,
  effect,
  format,
  fps,
  media,
  motion,
  path,
  quality,
  query,
  resolution,
  scroll,
  source,
  speed,
  start,
  theme,
  width,
  height,
  scale,
  uhd,
}) {
  const { hostname } = new URL(base)

  return [
    hostname,
    path,
    source === "thumbnail" ? "-thumbnail" : "",
    width && height ? `-${width}x${height}` : "",
    duration ? `-${duration}s` : "",
    fps ? `-${fps}fps` : "",
    quality ? `-q${quality}` : "",
    media ? `-${media}` : "",
    theme ? `-${theme}` : "",
    motion ? `-${motion}-motion` : "",
    contrast ? `-${contrast}-contrast` : "",
    start ? `-from-${start}` : "",
    speed ? `-${speed}x` : "",
    scroll ? `-to-${scroll}` : "",
    effect ? `-${effect}` : "",
    outputSize({ resolution, scale, uhd }),
    `.${format || DEFAULT_FORMAT}`,
    query,
  ]
    .filter((x) => x)
    .join("")
}

async function serveScreenshot(request, existing, format) {
  const headers = {
    "Content-Type": CONTENT_TYPES[format || DEFAULT_FORMAT],
    "Cache-Control": `public, max-age=${BROWSER_CACHE_TTL}`,
    ETag: existing.httpEtag,
    ...(existing.uploaded ? { "Last-Modified": new Date(existing.uploaded).toUTCString() } : {}),
  }

  // Browsers and crawlers that already have this copy only need telling it hasn't changed
  if (existing.httpEtag && request.headers?.get("If-None-Match") === existing.httpEtag) {
    return new Response(null, { status: 304, headers })
  }

  return new Response(existing.body, { headers })
}

// Deletes a stored screenshot so the next request makes a new one, for anyone holding PURGE_TOKEN
async function purge(request, env, settings) {
  const encoder = new TextEncoder()
  const given = encoder.encode(request.headers?.get("Authorization") ?? "")
  const expected = encoder.encode(`Bearer ${env.PURGE_TOKEN}`)

  if (!env.PURGE_TOKEN || given.byteLength !== expected.byteLength || !crypto.subtle.timingSafeEqual(given, expected)) {
    return new Response(null, { status: 401 })
  }

  await Promise.all([env.SCREENSHOTS.delete(cacheKey(settings)), caches.default.delete(request.url)])

  return new Response(null, { status: 204 })
}

// A link preview, or the site showing one of its own screenshots on its pages
function renders(request) {
  const referer = request.headers?.get("Referer")

  return RENDERERS.test(request.headers?.get("User-Agent") ?? "") || (!!referer && URL.parse(referer)?.host === new URL(request.url).host)
}

export default {
  async fetch(request, env, ctx) {
    const settings = settingsFor(request.url)

    // Say what's wrong with options that don't exist or are out of range, rather than ignoring a typo
    if (settings.error) {
      return new Response(settings.error, { status: 400, headers: { "Content-Type": "text/plain" } })
    }

    // Nothing to screenshot at the root
    if (settings.path === "/") {
      return new Response(null, { status: 404 })
    }

    if (request.method === "DELETE") {
      return await purge(request, env, settings)
    }

    // YouTube is only for videos from the YOUTUBE_CHANNELS. Checked before looking in storage, so that stored copies of
    // other videos aren't served, and only paths naming a video get that far, as storage keys add options to the path
    const { host, rest } = splitPath(settings.path)

    if (YOUTUBE_HOSTS.includes(host)) {
      const video = youtube(rest)

      if (!video || !(await allowed(video.id, env.YOUTUBE_CHANNELS))) {
        return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
      }
    }

    // Check R2 bucket for existing screenshot
    const existing = await env.SCREENSHOTS.get(cacheKey(settings))

    if (existing) {
      const uploaded = existing.uploaded ? new Date(existing.uploaded).getTime() : null

      // If stale, trigger background refresh for next visitor
      if (uploaded && Date.now() - uploaded > STORAGE_TTL * 1000 && renders(request)) {
        ctx.waitUntil(browserFor(env).fetch(request.url))
      }

      return await serveScreenshot(request, existing, settings.format)
    }

    // Not stored for anyone else to pick up, since a preview that comes along later must still get its screenshot made
    if (!renders(request)) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
    }

    // A page that failed moments ago is likely to fail again, so that's remembered for a few minutes
    const failed = await caches.default.match(request.url)

    if (failed) {
      return failed
    }

    // No existing screenshot, generate a new one
    const response = await browserFor(env).fetch(request.url)

    // Rate limits pass on their own, so they're left out, and so is a missing thumbnail, which YouTube may make any time
    const missing = settings.source === "thumbnail" && response.status === 404

    if (!response.ok && response.status !== 429 && !missing) {
      const headers = new Headers(response.headers)

      headers.set("Cache-Control", `public, max-age=${ERROR_TTL}`)

      const remember = (body) => caches.default.put(request.url, new Response(body, { status: response.status, headers }))

      ctx.waitUntil(response.clone().arrayBuffer().then(remember))
    }

    return response
  },
}

export class Browser {
  constructor(state, env) {
    this.state = state
    this.env = env
    this.pending = 0
    this.inflight = new Map()
    this.recordings = Promise.resolve()
    this.rendering = 0
    this.waiting = []
    this.storage = this.state.storage
  }

  async fetch(request) {
    const settings = settingsFor(request.url)
    const key = cacheKey(settings)

    if (!this.inflight.has(key)) {
      this.inflight.set(
        key,
        this.generate(settings, key).finally(() => this.inflight.delete(key)),
      )
    }

    return (await this.inflight.get(key)).clone()
  }

  async generate(settings, key) {
    const format = settings.format ?? DEFAULT_FORMAT

    // YouTube videos are reached through /youtu.be/<id> and the like, and other sites by naming them first when listed in EXTERNAL_DOMAINS
    const { host, rest } = splitPath(settings.path)
    const domains = list(this.env.EXTERNAL_DOMAINS)
    const tube = YOUTUBE_HOSTS.includes(host)
    const video = tube ? youtube(rest, settings.start) : null
    const external = tube || domains.includes(host)

    // Only a YouTube video has somewhere to start from
    if ((tube || settings.start) && !video) {
      return new Response(null, { status: 404 })
    }

    // YouTube's own thumbnail of a video, the moving one for animated formats
    const animated = VIDEO_FORMATS.includes(format)
    const found = settings.source === "thumbnail" ? await (animated ? preview(video.id) : picture(video.id)) : null

    if (settings.source === "thumbnail" && !found) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
    }

    const thumbnail = animated ? found : found?.image

    const { base, contrast, duration, effect, fps, media, motion, path, quality, resolution, scroll, speed, theme, width, height, scale } = {
      ...settings,
      scroll: settings.scroll?.split(";"),
      // A moving thumbnail plays for as long as it is
      duration: settings.duration ? parseInt(settings.duration, 10) : thumbnail ? undefined : DEFAULT_DURATION,
      fps: settings.fps && parseInt(settings.fps, 10),
      speed: settings.speed && parseInt(settings.speed, 10),
      quality: settings.quality && parseInt(settings.quality, 10),
      motion: settings.motion ?? (STILL_FORMATS.includes(format) ? "reduce" : undefined),
      // A moving thumbnail comes at YouTube's own size unless asked otherwise, as nothing is gained scaling it up
      width: parseInt(settings.width ?? (thumbnail && animated ? PREVIEW_WIDTH : DEFAULT_WIDTH), 10),
      height: parseInt(settings.height ?? (thumbnail && animated ? PREVIEW_HEIGHT : DEFAULT_HEIGHT), 10),
      scale: parseInt(settings.scale ?? DEFAULT_SCALE, 10),
      resolution: settings.uhd ? 2160 : settings.resolution && parseInt(settings.resolution, 10),
    }

    // A resolution sets the output height, keeping the page laid out at its own size. Larger output renders at a higher pixel
    // density; smaller output has Chrome draw each frame at that size, which keeps text crisper than shrinking it afterwards
    // Sides round to even numbers, which video needs and which gives the standard sizes, like 854x480 for 480p
    const even = (size) => Math.round(size / 2) * 2
    const output = resolution ? { width: even((width * resolution) / height), height: resolution } : { width: width * scale, height: height * scale }
    // Chrome captures at one scale, so it takes the larger of the two, with any pixel over cropped when encoding
    const zoom = Math.max(output.width / width, output.height / height)
    const shrink = Math.min(zoom, 1)

    // YouTube's own file will do when nothing about it is to change, which needs no browser
    const sized = (w, h) => output.width === w && output.height === h
    const asIs = animated
      ? format === "webp" && sized(PREVIEW_WIDTH, PREVIEW_HEIGHT) && ![duration, effect, fps, quality, speed].some(Boolean)
      : format === "jpg" && found?.full && sized(DEFAULT_WIDTH, DEFAULT_HEIGHT) && !quality

    if (thumbnail && asIs) {
      return await this.save(key, thumbnail, format)
    }

    const params = [
      ...(settings.query ? settings.query.replace(/^\?/, "").split("&") : []),
      ...(this.env.QUERY_PARAMS && !external ? this.env.QUERY_PARAMS.replace(/^\?/, "").split("&") : []),
    ]

    const query = params.length ? `?${params.join("&")}` : null

    let url = [base, path === "/home" ? "/" : path, query].filter((x) => x).join("")

    if (video) {
      url = video.url
    } else if (external) {
      url = `https://${host}${rest}${query ?? ""}`
    }

    try {
      await this.connect()
    } catch (e) {
      return this.error("Failed to launch browser", e.message)
    }

    this.pending++

    let screenshot

    try {
      const options = {
        contrast,
        duration,
        effect,
        external,
        format,
        fps,
        height,
        media,
        motion,
        output,
        quality,
        scroll,
        shrink,
        speed,
        theme,
        thumbnail,
        video,
        width,
        zoom,
      }

      // Recordings take minutes and work the browser hard enough that several at once crash it, so they take turns.
      // Converting a thumbnail is quick, so it doesn't wait behind them
      const render = () => this.limit(() => this.attempt(url, options))

      screenshot = await (VIDEO_FORMATS.includes(format) && !thumbnail ? this.queue(render) : render())

      // Pass error pages through instead of screenshotting them
      if (screenshot instanceof Response) {
        return screenshot
      }
    } catch (e) {
      console.error(`Failed to render ${url}: ${e.message}`)

      return this.error("Failed to render page", e.message)
    } finally {
      // Close the browser once it has been idle for BROWSER_KEEP_ALIVE seconds
      this.pending--
      await this.storage.setAlarm(Date.now() + BROWSER_KEEP_ALIVE * 1000)
    }

    return await this.save(key, screenshot, format)
  }

  // Stores a screenshot and responds with it, which still happens when it can't be stored
  async save(key, screenshot, format) {
    let saved

    try {
      saved = await this.env.SCREENSHOTS.put(key, screenshot)
    } catch (e) {
      console.error(`Failed to save ${key}: ${e.message}`)
    }

    return new Response(screenshot, {
      headers: {
        "Cache-Control": `public, max-age=${BROWSER_CACHE_TTL}`,
        "Content-Type": CONTENT_TYPES[format],
        Expires: new Date(Date.now() + BROWSER_CACHE_TTL * 1000).toUTCString(),
        ...(saved ? { ETag: saved.httpEtag, "Last-Modified": saved.uploaded.toUTCString() } : {}),
      },
    })
  }

  // Requests that arrive while the browser is launching share the launch
  async connect() {
    if (!this.browser?.connected) {
      this.launching ??= this.open().finally(() => {
        this.launching = null
      })
      this.browser = await this.launching
    }
  }

  // Uses the browser at BROWSER_URL when there is one, and Browser Rendering when there isn't or it can't be reached
  async open() {
    if (this.env.BROWSER_URL) {
      try {
        const browser = await connectTo(this.env)

        this.remote = true

        return browser
      } catch (e) {
        console.error(`Using Browser Rendering, since ${this.env.BROWSER_URL} can't be reached:`, e.message)
      }
    }

    this.remote = false

    // Only lab browsers have WebGL, which maps and globes need: since Chrome 159, Browser Rendering's standard browsers
    // can't use the software renderer that stands in for a GPU
    return await puppeteer.launch(this.env.MYBROWSER, { keep_alive: BROWSER_IDLE_LIMIT, lab: true })
  }

  queue(task) {
    const turn = this.recordings.then(task)

    this.recordings = turn.catch(() => {})

    return turn
  }

  // Runs a task once fewer than MAX_PAGES are rendering, first come first served
  async limit(task) {
    if (this.rendering >= MAX_PAGES) {
      await new Promise((resolve) => this.waiting.push(resolve))
    } else {
      this.rendering++
    }

    try {
      return await task()
    } finally {
      // A finished task hands its place straight to the next in line
      const next = this.waiting.shift()

      if (next) {
        next()
      } else {
        this.rendering--
      }
    }
  }

  // Retries a refused YouTube video, and once in a new browser when the browser dies, which takes everything in it down too
  async attempt(url, options) {
    let relaunched = false

    for (let attempt = 1; ; attempt++) {
      try {
        await this.connect()

        return await this.render(url, options)
      } catch (e) {
        if (!this.browser.connected && !relaunched) {
          relaunched = true
        } else if (!e.retry || attempt === YOUTUBE_ATTEMPTS) {
          throw e
        }
      }
    }
  }

  // Each attempt gets a fresh context, so nothing from a refused one carries over
  async render(url, options) {
    const { contrast, duration, effect, external, format, fps, height, media, motion, output, quality, scroll, shrink, speed, theme, thumbnail } = options
    const { video, width, zoom } = options
    const context = await this.browser.createBrowserContext()

    try {
      const page = await context.newPage()

      if (thumbnail) {
        return VIDEO_FORMATS.includes(format)
          ? await convert(page, thumbnail, { format, ...output, duration, effect, fps, quality, speed })
          : await poster(page, thumbnail, { format, ...output, quality: quality ?? DEFAULT_QUALITY })
      }

      // Only the site itself is sent the Access token, as other hosts like Google Fonts refuse requests carrying it
      if (!external && this.env.CF_ACCESS_CLIENT_ID && this.env.CF_ACCESS_CLIENT_SECRET) {
        const session = await page.createCDPSession()
        const access = [
          { name: "CF-Access-Client-Id", value: this.env.CF_ACCESS_CLIENT_ID },
          { name: "CF-Access-Client-Secret", value: this.env.CF_ACCESS_CLIENT_SECRET },
        ]

        session.on("Fetch.requestPaused", ({ requestId, request }) => {
          const headers = [...Object.entries(request.headers).map(([name, value]) => ({ name, value })), ...access]

          // A request can be gone by now, e.g. when the page is closing
          session.send("Fetch.continueRequest", { requestId, headers }).catch(() => {})
        })

        await session.send("Fetch.enable", { patterns: [{ urlPattern: `${new URL(url).origin}/*` }] })
      }

      await page.setViewport({ width, height, deviceScaleFactor: Math.max(zoom, 1) })

      // Emulate media queries like @media print or (prefers-color-scheme: dark). Puppeteer's own helper won't take
      // prefers-contrast, so this goes to Chrome directly, on a session that stays open as long as the page
      const features = [
        theme && { name: "prefers-color-scheme", value: theme },
        contrast && { name: "prefers-contrast", value: contrast },
        motion && { name: "prefers-reduced-motion", value: motion },
      ].filter((x) => x)

      if (media || features.length) {
        const session = await page.createCDPSession()

        await session.send("Emulation.setEmulatedMedia", { media: media ?? "", features })
      }

      await (VIDEO_FORMATS.includes(format) ? prepare(page) : page.evaluateOnNewDocument(throttle))

      // YouTube's player never lets the network go idle, so there's no waiting for the whole page
      const response = await page.goto(url, { waitUntil: video ? "domcontentloaded" : "load" })

      if (!response.ok() && video) {
        throw Object.assign(new Error(`YouTube: ${response.status()}`), { retry: true })
      }

      if (!response.ok()) {
        return new Response(null, { status: response.status() })
      }

      // Wait for requests to finish rather than for Chrome to call the page idle, which a busy page like one drawing
      // WebGL without a GPU never reaches, and capture anyway if a page keeps polling, e.g. a Turnstile widget
      if (video) {
        // A still without a start is of the first frame, while a recording picks its own
        await cue(page, { id: video.id, start: video.start ?? (VIDEO_FORMATS.includes(format) ? null : 0) })
      } else {
        await page.waitForNetworkIdle({ timeout: NETWORK_IDLE_TIMEOUT }).catch(timedOut)

        // A map or globe keeps drawing after its requests finish, and loads more tiles as it does, so stills wait for it to
        // stop asking for frames and then for those requests. One that never stops, like a spinning globe, is caught anyway
        if (!VIDEO_FORMATS.includes(format)) {
          await page
            .waitForFunction(`performance.now() - (window.screenshotFrameRequested ?? -Infinity) > ${FRAMES_IDLE_TIME}`, {
              polling: 100,
              timeout: FRAMES_IDLE_TIMEOUT,
            })
            .catch(timedOut)
          await page.waitForNetworkIdle({ timeout: NETWORK_IDLE_TIMEOUT }).catch(timedOut)
        }

        await page.evaluate("document.fonts.ready")
      }

      if (VIDEO_FORMATS.includes(format)) {
        return await record(page, {
          format,
          ...output,
          duration,
          effect,
          fps,
          quality,
          scroll,
          speed,
          clip: shrink < 1 ? { x: 0, y: 0, width, height, scale: shrink } : undefined,
        })
      }

      if (format === "pdf") {
        return await page.pdf({
          format: "A4",
          margin: { top: 20, right: 40, bottom: 20, left: 40 },
        })
      }

      return await page.screenshot({
        clip: { width, height, x: 0, y: 0, scale: shrink },
        ...(format === "jpg" ? { type: "jpeg", quality: quality ?? DEFAULT_QUALITY } : {}),
      })
    } finally {
      await context.close().catch(() => {})
    }
  }

  async alarm() {
    // A screenshot in progress will schedule another alarm when it finishes
    if (this.pending === 0 && this.browser) {
      try {
        // A browser of our own keeps running for next time, so only the connection to it closes
        await (this.remote ? this.browser.disconnect() : this.browser.close())
      } catch (_e) {
        // Ignore errors when closing
      }
      this.browser = null
    }
  }

  error(reason, message) {
    const isRateLimit = message?.includes("429") || message?.includes("Rate limit")

    return new Response(isRateLimit ? "Browser Rendering API rate limit exceeded. Please try again later." : `${reason}: ${message}`, {
      status: isRateLimit ? 429 : 500,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain",
        ...(isRateLimit ? { "Retry-After": "60" } : {}),
      },
    })
  }
}
