import puppeteer from "@cloudflare/puppeteer"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import worker, { Browser } from "../src/index.js"
import { convert, prepare, record } from "../src/video.js"
import { allowed, cue, preview as findPreview, picture, poster } from "../src/youtube.js"

vi.mock("@cloudflare/puppeteer", () => ({
  default: { connect: vi.fn(), launch: vi.fn() },
}))

vi.mock("../src/throttle.browser.js", () => ({ default: "throttle-source" }))

vi.mock("../src/youtube.js", async (importOriginal) => ({
  ...(await importOriginal()),
  allowed: vi.fn().mockResolvedValue(true),
  cue: vi.fn().mockResolvedValue(undefined),
  picture: vi.fn(),
  poster: vi.fn().mockResolvedValue("drawn-bytes"),
  preview: vi.fn().mockResolvedValue(null),
}))

vi.mock("../src/video.js", () => ({
  convert: vi.fn().mockResolvedValue("converted-bytes"),
  prepare: vi.fn().mockResolvedValue(undefined),
  record: vi.fn().mockResolvedValue("video-bytes"),
}))

function createMockPage() {
  const session = { on: vi.fn(), send: vi.fn().mockResolvedValue(undefined) }
  return {
    session,
    createCDPSession: vi.fn().mockResolvedValue(session),
    setViewport: vi.fn().mockResolvedValue(undefined),
    goto: vi.fn().mockResolvedValue({ ok: () => true, status: () => 200 }),
    waitForNetworkIdle: vi.fn().mockResolvedValue(undefined),
    waitForFunction: vi.fn().mockResolvedValue(undefined),
    evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(undefined),
    pdf: vi.fn().mockResolvedValue("pdf-bytes"),
    screenshot: vi.fn().mockResolvedValue("png-bytes"),
    close: vi.fn().mockResolvedValue(undefined),
  }
}

function createMockBrowserInstance() {
  const page = createMockPage()
  const context = {
    newPage: vi.fn().mockResolvedValue(page),
    close: vi.fn().mockResolvedValue(undefined),
  }
  return {
    page,
    context,
    connected: true,
    createBrowserContext: vi.fn().mockResolvedValue(context),
    close: vi.fn().mockResolvedValue(undefined),
  }
}

function createStorage() {
  return { setAlarm: vi.fn().mockResolvedValue(undefined) }
}

// What a link preview sends, which screenshots are made for
function preview(url, headers = {}) {
  return { url, headers: new Headers({ "User-Agent": "Twitterbot/1.0", ...headers }) }
}

function createEnv(overrides = {}) {
  const stub = { fetch: vi.fn() }
  return {
    MYBROWSER: {},
    SCREENSHOTS: {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    BROWSER: {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stub),
    },
    stub,
    ...overrides,
  }
}

function createCtx() {
  return { waitUntil: vi.fn() }
}

// Workers have these, Node doesn't
crypto.subtle.timingSafeEqual ??= (a, b) => Buffer.from(a).equals(Buffer.from(b))

describe("worker.fetch", () => {
  let env
  let ctx

  beforeEach(() => {
    env = createEnv()
    ctx = createCtx()
    globalThis.caches = {
      default: {
        match: vi.fn().mockResolvedValue(undefined),
        put: vi.fn().mockResolvedValue(undefined),
        delete: vi.fn().mockResolvedValue(true),
      },
    }
  })

  it("returns an empty 404 for the root instead of screenshotting it", async () => {
    const response = await worker.fetch(preview("https://example.com/screenshots/"), env, ctx)

    expect(response.status).toBe(404)
    expect(await response.text()).toBe("")
    expect(env.SCREENSHOTS.get).not.toHaveBeenCalled()
  })

  it("serves a fresh cached screenshot without triggering a background refresh", async () => {
    env.SCREENSHOTS.get.mockResolvedValue({
      body: "cached-bytes",
      uploaded: new Date().toISOString(),
    })

    const response = await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)

    expect(env.SCREENSHOTS.get).toHaveBeenCalledWith("example.com/foo/bar.png")
    expect(await response.text()).toBe("cached-bytes")
    expect(response.headers.get("Content-Type")).toBe("image/png")
    expect(response.headers.get("Cache-Control")).toContain("public")
    expect(env.BROWSER.get).not.toHaveBeenCalled()
  })

  it("serves a cached PDF with the correct content type", async () => {
    env.SCREENSHOTS.get.mockResolvedValue({
      body: "cached-pdf-bytes",
      uploaded: new Date().toISOString(),
    })

    const response = await worker.fetch(preview("https://example.com/screenshot/foo/bar.pdf"), env, ctx)

    expect(response.headers.get("Content-Type")).toBe("application/pdf")
  })

  it("serves a cached video with the correct content type", async () => {
    env.SCREENSHOTS.get.mockResolvedValue({
      body: "cached-mp4-bytes",
      uploaded: new Date().toISOString(),
    })

    const response = await worker.fetch(preview("https://example.com/screenshot/foo/bar.mp4"), env, ctx)

    expect(response.headers.get("Content-Type")).toBe("video/mp4")
  })

  it("defaults to png content type when the cached entry has no format", async () => {
    env.SCREENSHOTS.get.mockResolvedValue({
      body: "cached-bytes",
      uploaded: new Date().toISOString(),
    })

    const response = await worker.fetch(preview("https://example.com/screenshots/foo/bar"), env, ctx)

    expect(response.headers.get("Content-Type")).toBe("image/png")
  })

  it("does not trigger a background refresh when the cached entry has no upload time", async () => {
    env.SCREENSHOTS.get.mockResolvedValue({ body: "cached-bytes", uploaded: null })

    await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)

    expect(env.BROWSER.get).not.toHaveBeenCalled()
  })

  it("serves the stale cached copy while refreshing it in the background", async () => {
    const staleDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    env.SCREENSHOTS.get.mockResolvedValue({ body: "stale-bytes", uploaded: staleDate })
    env.stub.fetch.mockResolvedValue(new Response("fresh-bytes", { status: 200 }))

    const response = await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)

    expect(await response.text()).toBe("stale-bytes")
    expect(env.stub.fetch).toHaveBeenCalledWith("https://example.com/screenshot/foo/bar.png")
    expect(await ctx.waitUntil.mock.calls[0][0]).toBeInstanceOf(Response)
  })

  it("serves a scraper the stale copy without refreshing it", async () => {
    const staleDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    env.SCREENSHOTS.get.mockResolvedValue({ body: "stale-bytes", uploaded: staleDate })
    const scraper = { url: "https://example.com/screenshot/foo/bar.png", headers: new Headers({ "User-Agent": "Mozilla/5.0 Chrome/159.0.0.0" }) }

    const response = await worker.fetch(scraper, env, ctx)

    expect(await response.text()).toBe("stale-bytes")
    expect(env.stub.fetch).not.toHaveBeenCalled()
  })

  it("makes nothing for a scraper, and keeps the miss out of caches so a preview still gets it made", async () => {
    const scraper = { url: "https://example.com/screenshot/foo/bar.png", headers: new Headers({ "User-Agent": "Mozilla/5.0 Chrome/159.0.0.0" }) }

    const response = await worker.fetch(scraper, env, ctx)

    expect(response.status).toBe(404)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(env.stub.fetch).not.toHaveBeenCalled()
  })

  it("makes nothing for a request with no headers", async () => {
    const response = await worker.fetch({ url: "https://example.com/screenshot/foo/bar.png" }, env, ctx)

    expect(response.status).toBe(404)
    expect(env.stub.fetch).not.toHaveBeenCalled()
  })

  it("makes screenshots the site shows on its own pages", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))
    const page = { url: "https://example.com/screenshot/foo/bar.mp4", headers: new Headers({ Referer: "https://example.com/about" }) }

    const response = await worker.fetch(page, env, ctx)

    expect(await response.text()).toBe("bytes")
  })

  it("makes nothing for another site's pages or a referer that isn't a URL", async () => {
    for (const referer of ["https://elsewhere.com/", "nonsense"]) {
      const response = await worker.fetch({ url: "https://example.com/screenshot/foo/bar.png", headers: new Headers({ Referer: referer }) }, env, ctx)

      expect(response.status).toBe(404)
    }

    expect(env.stub.fetch).not.toHaveBeenCalled()
  })

  it("makes screenshots for warm-og and link previews", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    for (const agent of ["Mozilla/5.0 (compatible; warm-og; +https://steve.ly)", "facebookexternalhit/1.1", "WhatsApp/2.23", "Slackbot-LinkExpanding 1.0"]) {
      await worker.fetch({ url: "https://example.com/screenshot/foo/bar.png", headers: new Headers({ "User-Agent": agent }) }, env, ctx)
    }

    expect(env.stub.fetch).toHaveBeenCalledTimes(4)
  })

  it("fetches and serves a new screenshot on a cache miss", async () => {
    env.stub.fetch.mockResolvedValue(new Response("brand-new-bytes", { status: 200 }))

    const response = await worker.fetch(preview("https://example.com/screenshot/1024x768/foo/bar.png"), env, ctx)

    expect(env.SCREENSHOTS.get).toHaveBeenCalledWith("example.com/foo/bar-1024x768.png")
    expect(env.stub.fetch).toHaveBeenCalledWith("https://example.com/screenshot/1024x768/foo/bar.png")
    expect(await response.text()).toBe("brand-new-bytes")
    expect(env.SCREENSHOTS.put).not.toHaveBeenCalled()
  })

  it("builds the cache key from scale, format, and query string", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/foo/bar.pdf?dark=on"), env, ctx)

    expect(env.SCREENSHOTS.get).toHaveBeenCalledWith("example.com/foo/bar.pdf?dark=on")
  })

  it("includes duration, start and scroll in the cache key, whichever order they come in", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/1200x630/duration=20s/foo/bar@2x.mp4"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/scroll=300px,duration=2s/foo/bar.mp4"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/duration=8s,scroll=year-2026;2000px;0px/foo/bar.mp4"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/start=1m15s,duration=5s/youtube/_TcEfYlW4PA.mp4"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([
      ["example.com/foo/bar-1200x630-20s@2x.mp4"],
      ["example.com/foo/bar-2s-to-300px.mp4"],
      ["example.com/foo/bar-8s-to-year-2026;2000px;0px.mp4"],
      ["example.com/youtube/_TcEfYlW4PA-5s-from-1m15s.mp4"],
    ])
  })

  it("includes speed in the cache key of videos only", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/speed=2x/foo/bar.webp"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/speed=2x/foo/bar.png"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([["example.com/foo/bar-2x.webp"], ["example.com/foo/bar.png"]])
  })

  it("includes fps and quality in the cache key", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/quality=60,fps=8,duration=10s/foo/bar@480p.webp"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/fps=15/foo/bar.gif"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([["example.com/foo/bar-10s-8fps-q60@480p.webp"], ["example.com/foo/bar-15fps.gif"]])
  })

  it("includes emulated media in the cache key", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/motion=reduce,theme=dark/foo/bar.mp4"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/media=print,contrast=more,theme=light/foo/bar.png"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([["example.com/foo/bar-dark-reduce-motion.mp4"], ["example.com/foo/bar-print-light-more-contrast.png"]])
  })

  it("stores options given in any order as the same file", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/duration=10s,quality=50,theme=dark/foo/bar.mp4"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/theme=dark,quality=50,duration=10s/foo/bar.mp4"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([["example.com/foo/bar-10s-q50-dark.mp4"], ["example.com/foo/bar-10s-q50-dark.mp4"]])
  })

  it("still takes color-scheme, the old name for theme, storing it as the same file", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/color-scheme=dark/foo/bar.png"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/theme=dark/foo/bar.png"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([["example.com/foo/bar-dark.png"], ["example.com/foo/bar-dark.png"]])
  })

  it("includes the effect in the cache key", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/effect=crt/foo/bar.mp4"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/effect=crt/foo/bar.png"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([["example.com/foo/bar-crt.mp4"], ["example.com/foo/bar.png"]])
  })

  it("ignores options the format doesn't use, storing them as the same file", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/quality=50/foo/bar.gif"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/quality=50,duration=10s,fps=8,scroll=a/foo/bar"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/media=print,theme=dark/foo/bar.pdf"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/media=screen/foo/bar.png"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/media=screen/foo/bar.pdf"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/motion=reduce/foo/bar.png"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/motion=no-preference/foo/bar.png"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/motion=no-preference/foo/bar.mp4"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([
      ["example.com/foo/bar.gif"],
      ["example.com/foo/bar.png"],
      ["example.com/foo/bar-dark.pdf"],
      ["example.com/foo/bar.png"],
      ["example.com/foo/bar-screen.pdf"],
      ["example.com/foo/bar.png"],
      ["example.com/foo/bar-no-preference-motion.png"],
      ["example.com/foo/bar.mp4"],
    ])
  })

  it("says which option is unknown or invalid", async () => {
    const unknown = await worker.fetch(preview("https://example.com/screenshot/duration=5s,colorscheme=dark/foo/bar.png"), env, ctx)
    const invalid = await worker.fetch(preview("https://example.com/screenshot/duration=60s/foo/bar.mp4"), env, ctx)

    expect(await unknown.text()).toBe("Unknown option: colorscheme")
    expect(unknown.headers.get("Content-Type")).toBe("text/plain")
    expect(await invalid.text()).toBe("Invalid duration: 60s")
  })

  it("returns a 400 for a source on anything but a YouTube video", async () => {
    for (const rest of ["source=thumbnail/foo/bar.png", "source=video/foo/bar.mp4", "source=thumbnail/foo/bar.pdf"]) {
      const response = await worker.fetch(preview(`https://example.com/screenshot/${rest}`), env, ctx)

      expect(response.status).toBe(400)
      expect(await response.text()).toMatch(/^Invalid source: (video|thumbnail) is only for YouTube videos$/)
    }
  })

  it("doesn't remember a missing thumbnail", async () => {
    env.stub.fetch.mockResolvedValue(new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } }))

    const response = await worker.fetch(preview("https://example.com/screenshot/source=thumbnail/youtu.be/_TcEfYlW4PA.webp"), env, ctx)

    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(caches.default.put).not.toHaveBeenCalled()
  })

  it("still returns a 400 for invalid options the format doesn't use", async () => {
    for (const url of ["quality=0/foo/bar.gif", "duration=60s/foo/bar.png", "media=tv/foo/bar.pdf"]) {
      const response = await worker.fetch({ url: `https://example.com/screenshot/${url}` }, env, ctx)

      expect(response.status).toBe(400)
    }

    expect(env.SCREENSHOTS.get).not.toHaveBeenCalled()
  })

  it("returns a 400 for options that don't exist or are out of range", async () => {
    for (const options of [
      "duration=60s",
      "duration=2",
      "scroll=a.b",
      "scroll=a;;b",
      "scroll=a;",
      "steps=3",
      "scrollto=a",
      "start=75",
      "start=-5s",
      "start=1m15",
      "speed=2s",
      "speed=2",
      "speed=0x",
      "speed=9x",
      "constructor=1",
      "duration=2s,zoom=2",
      "fps=0",
      "fps=31",
      "fps=15fps",
      "quality=0",
      "quality=101",
      "theme=blue",
      "color-scheme=blue",
      "colorscheme=dark",
      "prefers-color-scheme=dark",
      "contrast=custom",
      "media=tv",
      "motion=none",
      "reduced-motion=reduce",
    ]) {
      const response = await worker.fetch({ url: `https://example.com/screenshot/${options}/foo/bar.mp4` }, env, ctx)

      expect(response.status).toBe(400)
    }

    expect(env.SCREENSHOTS.get).not.toHaveBeenCalled()
  })

  it("includes resolution in the cache key, storing 2160p and 4k as one file", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/1200x630/duration=3s/foo/bar@480p.webp"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/foo/bar@2160p.png"), env, ctx)
    await worker.fetch(preview("https://example.com/screenshot/foo/bar@4k.png"), env, ctx)

    expect(env.SCREENSHOTS.get.mock.calls).toEqual([
      ["example.com/foo/bar-1200x630-3s@480p.webp"],
      ["example.com/foo/bar@4k.png"],
      ["example.com/foo/bar@4k.png"],
    ])
  })

  it("includes scale in the cache key", async () => {
    env.stub.fetch.mockResolvedValue(new Response("bytes", { status: 200 }))

    await worker.fetch(preview("https://example.com/screenshot/foo/bar@2x.png"), env, ctx)

    expect(env.SCREENSHOTS.get).toHaveBeenCalledWith("example.com/foo/bar@2x.png")
  })

  it("passes a failed cache-miss fetch through", async () => {
    env.stub.fetch.mockResolvedValue(new Response("boom", { status: 502 }))

    const response = await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)

    expect(response.status).toBe(502)
    expect(await response.text()).toBe("boom")
  })

  it("remembers failures for a few minutes", async () => {
    env.stub.fetch.mockResolvedValue(
      new Response("Failed to render page: boom", { status: 500, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" } }),
    )

    await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)
    await ctx.waitUntil.mock.calls[0][0]

    const [url, remembered] = caches.default.put.mock.calls[0]

    expect(url).toBe("https://example.com/screenshot/foo/bar.png")
    expect(remembered.status).toBe(500)
    expect(remembered.headers.get("Cache-Control")).toBe("public, max-age=300")
    expect(remembered.headers.get("Content-Type")).toBe("text/plain")
    expect(await remembered.text()).toBe("Failed to render page: boom")
  })

  it("remembers error pages passed through from the site", async () => {
    env.stub.fetch.mockResolvedValue(new Response(null, { status: 404 }))

    await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)
    await ctx.waitUntil.mock.calls[0][0]

    const [, remembered] = caches.default.put.mock.calls[0]

    expect(remembered.status).toBe(404)
    expect(remembered.headers.get("Cache-Control")).toBe("public, max-age=300")
    expect(await remembered.text()).toBe("")
  })

  it("serves a remembered failure without rendering again", async () => {
    caches.default.match.mockResolvedValue(new Response(null, { status: 404 }))

    const response = await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)

    expect(response.status).toBe(404)
    expect(caches.default.match).toHaveBeenCalledWith("https://example.com/screenshot/foo/bar.png")
    expect(env.stub.fetch).not.toHaveBeenCalled()
  })

  it("doesn't remember successes or rate limits", async () => {
    for (const status of [200, 429]) {
      env.stub.fetch.mockResolvedValue(new Response("bytes", { status }))

      await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)
    }

    expect(ctx.waitUntil).not.toHaveBeenCalled()
  })

  it("tells clients with the current copy that it hasn't changed", async () => {
    const uploaded = new Date("2026-10-01T00:00:00Z")
    env.SCREENSHOTS.get.mockResolvedValue({ body: "cached-bytes", uploaded, httpEtag: '"abc"' })

    const fresh = await worker.fetch(preview("https://example.com/screenshot/foo/bar.png"), env, ctx)
    const unchanged = await worker.fetch(preview("https://example.com/screenshot/foo/bar.png", { "If-None-Match": '"abc"' }), env, ctx)

    expect(fresh.status).toBe(200)
    expect(fresh.headers.get("ETag")).toBe('"abc"')
    expect(fresh.headers.get("Last-Modified")).toBe(uploaded.toUTCString())
    expect(unchanged.status).toBe(304)
    expect(unchanged.headers.get("ETag")).toBe('"abc"')
    expect(await unchanged.text()).toBe("")
  })

  it("serves JPEGs", async () => {
    env.SCREENSHOTS.get.mockResolvedValue({ body: "cached-bytes", uploaded: new Date().toISOString() })

    const response = await worker.fetch(preview("https://example.com/screenshot/quality=60/foo/bar.jpg"), env, ctx)

    expect(env.SCREENSHOTS.get).toHaveBeenCalledWith("example.com/foo/bar-q60.jpg")
    expect(response.headers.get("Content-Type")).toBe("image/jpeg")
  })

  describe("purging", () => {
    const purge = (authorization) =>
      worker.fetch(
        {
          url: "https://example.com/screenshot/theme=dark/foo/bar.png?a=b",
          method: "DELETE",
          headers: new Headers(authorization ? { Authorization: authorization } : {}),
        },
        env,
        ctx,
      )

    it("deletes the stored screenshot and any remembered failure", async () => {
      env.PURGE_TOKEN = "secret"

      const response = await purge("Bearer secret")

      expect(response.status).toBe(204)
      expect(env.SCREENSHOTS.delete).toHaveBeenCalledWith("example.com/foo/bar-dark.png?a=b")
      expect(caches.default.delete).toHaveBeenCalledWith("https://example.com/screenshot/theme=dark/foo/bar.png?a=b")
      expect(env.stub.fetch).not.toHaveBeenCalled()
    })

    it("refuses without the right token", async () => {
      for (const [token, authorization] of [
        [undefined, "Bearer undefined"],
        ["secret", undefined],
        ["secret", "Bearer secreT"],
        ["secret", "Bearer secret2"],
      ]) {
        env.PURGE_TOKEN = token

        const response = await purge(authorization)

        expect(response.status).toBe(401)
      }

      expect(env.SCREENSHOTS.delete).not.toHaveBeenCalled()
    })
  })

  describe("YouTube", () => {
    const forms = [
      "youtu.be/_TcEfYlW4PA",
      "youtube/_TcEfYlW4PA.webp",
      "youtube.com/watch/_TcEfYlW4PA.mp4",
      "www.youtube.com/shorts/_TcEfYlW4PA@480p.gif",
      "m.youtube.com/live/_TcEfYlW4PA.png?x=1",
      "320x180/duration=3s,start=1m/youtube.com/embed/_TcEfYlW4PA.webp",
      "foo/screenshots/youtu.be/_TcEfYlW4PA.webp",
    ]

    it("gives nothing for a video that isn't allowed, not even a stored copy", async () => {
      vi.mocked(allowed).mockResolvedValue(false)
      env.YOUTUBE_CHANNELS = "@ValleySignal"
      env.SCREENSHOTS.get.mockResolvedValue({ body: "stored", httpEtag: '"abc"' })

      for (const form of forms) {
        const response = await worker.fetch(preview(`https://example.com/screenshots/${form}`), env, ctx)

        expect(response.status).toBe(404)
        expect(response.headers.get("Cache-Control")).toBe("no-store")
      }

      expect(allowed).toHaveBeenCalledTimes(forms.length)
      expect(allowed).toHaveBeenLastCalledWith("_TcEfYlW4PA", "@ValleySignal")
      expect(env.SCREENSHOTS.get).not.toHaveBeenCalled()
      expect(env.stub.fetch).not.toHaveBeenCalled()
      expect(caches.default.put).not.toHaveBeenCalled()
      vi.mocked(allowed).mockResolvedValue(true)
    })

    it("serves stored copies of allowed videos", async () => {
      env.SCREENSHOTS.get.mockResolvedValue({ body: "stored", httpEtag: '"abc"' })

      const response = await worker.fetch(preview("https://example.com/screenshots/youtu.be/_TcEfYlW4PA.webp"), env, ctx)

      expect(await response.text()).toBe("stored")
    })

    it("gives nothing for a path without a video, which storage could mistake for one with options", async () => {
      vi.mocked(allowed).mockClear()
      env.SCREENSHOTS.get.mockResolvedValue({ body: "stored", httpEtag: '"abc"' })

      for (const path of ["youtube", "youtube/_TcEfYlW4PA-5s.mp4", "youtu.be/_TcEfYlW4PA-320x180"]) {
        const response = await worker.fetch(preview(`https://example.com/screenshots/${path}`), env, ctx)

        expect(response.status).toBe(404)
      }

      expect(allowed).not.toHaveBeenCalled()
      expect(env.SCREENSHOTS.get).not.toHaveBeenCalled()
    })

    it("has no videos without YOUTUBE_CHANNELS, and asks YouTube nothing", async () => {
      const real = await vi.importActual("../src/youtube.js")
      vi.mocked(allowed).mockImplementation(real.allowed)
      vi.stubGlobal("fetch", vi.fn())

      for (const form of forms) {
        const response = await worker.fetch(preview(`https://example.com/screenshots/${form}`), env, ctx)

        expect(response.status).toBe(404)
      }

      expect(fetch).not.toHaveBeenCalled()
      expect(env.stub.fetch).not.toHaveBeenCalled()
      vi.mocked(allowed).mockReset().mockResolvedValue(true)
      vi.unstubAllGlobals()
    })
  })
})

describe("Browser", () => {
  let env
  let state
  let browser
  let instance

  beforeEach(() => {
    env = createEnv()
    state = { storage: createStorage() }
    instance = createMockBrowserInstance()
    puppeteer.launch.mockReset()
    puppeteer.launch.mockResolvedValue(instance)
    browser = new Browser(state, env)
  })

  it("saves what it makes to R2 under the cache key", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/1200x630/foo/bar.png?dark=on" })

    expect(env.SCREENSHOTS.put).toHaveBeenCalledWith("example.com/foo/bar-1200x630.png?dark=on", "png-bytes")
  })

  it("sends the saved copy's ETag", async () => {
    const uploaded = new Date("2026-10-01T00:00:00Z")
    env.SCREENSHOTS.put.mockResolvedValue({ httpEtag: '"abc"', uploaded })

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar" })

    expect(response.headers.get("ETag")).toBe('"abc"')
    expect(response.headers.get("Last-Modified")).toBe(uploaded.toUTCString())
  })

  it("takes JPEGs at the requested quality", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.jpg" })
    await browser.fetch({ url: "https://example.com/screenshot/quality=60/foo/bar.jpg" })

    expect(instance.page.screenshot.mock.calls.map(([options]) => [options.type, options.quality])).toEqual([
      ["jpeg", 80],
      ["jpeg", 60],
    ])
  })

  it("still serves a screenshot it could not save", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    env.SCREENSHOTS.put.mockRejectedValue(new Error("R2 down"))

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar" })

    expect(await response.text()).toBe("png-bytes")
    expect(error).toHaveBeenCalledWith("Failed to save example.com/foo/bar.png: R2 down")
    error.mockRestore()
  })

  it("shares one recording between requests for the same screenshot", async () => {
    const url = "https://example.com/screenshot/foo/bar"

    const responses = await Promise.all([browser.fetch({ url }), browser.fetch({ url })])

    expect(instance.page.screenshot).toHaveBeenCalledTimes(1)
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual(["png-bytes", "png-bytes"])

    await browser.fetch({ url })

    expect(instance.page.screenshot).toHaveBeenCalledTimes(2)
  })

  it("launches a browser and takes a screenshot with default dimensions", async () => {
    const response = await browser.fetch({
      url: "https://example.com/screenshot/foo/bar",
    })

    expect(puppeteer.launch).toHaveBeenCalledWith(env.MYBROWSER, { keep_alive: 600000, lab: true })
    expect(instance.page.setViewport).toHaveBeenCalledWith({
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
    })
    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/foo/bar", { waitUntil: "load" })
    expect(instance.page.waitForNetworkIdle).toHaveBeenCalledWith({ timeout: 5000 })
    expect(instance.page.evaluate).toHaveBeenCalledWith("document.fonts.ready")
    expect(instance.page.screenshot).toHaveBeenCalledWith({
      clip: { width: 1280, height: 720, x: 0, y: 0, scale: 1 },
    })
    expect(instance.page.pdf).not.toHaveBeenCalled()
    expect(instance.page.session.send).not.toHaveBeenCalledWith("Fetch.enable", expect.anything())
    expect(response.headers.get("Content-Type")).toBe("image/png")
    expect(await response.text()).toBe("png-bytes")
    expect(state.storage.setAlarm).toHaveBeenCalled()
    expect(browser.pending).toBe(0)
  })

  it("passes error pages through without screenshotting them", async () => {
    instance.page.goto.mockResolvedValue({ ok: () => false, status: () => 404 })

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(response.status).toBe(404)
    expect(await response.text()).toBe("")
    expect(instance.page.screenshot).not.toHaveBeenCalled()
    expect(instance.context.close).toHaveBeenCalled()
    expect(state.storage.setAlarm).toHaveBeenCalled()
  })

  it("captures a page that never stops making requests once the wait for it times out", async () => {
    instance.page.waitForNetworkIdle.mockRejectedValue(Object.assign(new Error("Timed out"), { name: "TimeoutError" }))

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(response.status).toBe(200)
    expect(instance.page.screenshot).toHaveBeenCalled()
  })

  it("waits for a still's page to stop asking for frames, then for the requests that set off", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(instance.page.waitForFunction).toHaveBeenCalledWith("performance.now() - (window.screenshotFrameRequested ?? -Infinity) > 1000", {
      polling: 100,
      timeout: 10000,
    })
    expect(instance.page.waitForNetworkIdle).toHaveBeenCalledTimes(2)
    expect(instance.page.waitForFunction.mock.invocationCallOrder[0]).toBeLessThan(instance.page.waitForNetworkIdle.mock.invocationCallOrder[1])
  })

  it("captures a page that never stops asking for frames once the wait for it times out", async () => {
    instance.page.waitForFunction.mockRejectedValue(Object.assign(new Error("Timed out"), { name: "TimeoutError" }))

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(response.status).toBe(200)
    expect(instance.page.screenshot).toHaveBeenCalled()
  })

  it("still fails on other errors while waiting for the page to go quiet", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    instance.page.waitForNetworkIdle.mockRejectedValue(new Error("Target closed"))

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(response.status).toBe(500)
    expect(instance.page.screenshot).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it("returns a 500 and cleans up when the page fails to load", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    instance.page.goto.mockRejectedValue(new Error("timeout"))
    instance.context.close.mockRejectedValue(new Error("already closed"))

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(response.status).toBe(500)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(await response.text()).toBe("Failed to render page: timeout")
    expect(error).toHaveBeenCalledWith("Failed to render https://example.com/foo/bar: timeout")
    expect(instance.context.close).toHaveBeenCalled()
    expect(env.SCREENSHOTS.put).not.toHaveBeenCalled()
    expect(state.storage.setAlarm).toHaveBeenCalled()
    expect(browser.pending).toBe(0)
    error.mockRestore()
  })

  it("generates a PDF with dimensions and scale parsed from the URL", async () => {
    const response = await browser.fetch({
      url: "https://example.com/screenshot/1024x768/foo/bar@2x.pdf?dark=on",
    })

    expect(instance.page.setViewport).toHaveBeenCalledWith({
      width: 1024,
      height: 768,
      deviceScaleFactor: 2,
    })
    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/foo/bar?dark=on", { waitUntil: "load" })
    expect(instance.page.pdf).toHaveBeenCalledWith({
      format: "A4",
      margin: { top: 20, right: 40, bottom: 20, left: 40 },
    })
    expect(instance.page.screenshot).not.toHaveBeenCalled()
    expect(response.headers.get("Content-Type")).toBe("application/pdf")
    expect(await response.text()).toBe("pdf-bytes")
  })

  it("records an MP4 at the scaled dimensions for the requested duration", async () => {
    vi.mocked(record).mockResolvedValue("mp4-bytes")

    const response = await browser.fetch({
      url: "https://example.com/screenshot/1200x630/duration=20s/foo/bar@2x.mp4",
    })

    expect(prepare).toHaveBeenCalledWith(instance.page)
    expect(instance.page.evaluateOnNewDocument).not.toHaveBeenCalled()
    expect(instance.page.waitForFunction).not.toHaveBeenCalled()
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(instance.page.goto.mock.invocationCallOrder[0])
    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/foo/bar", { waitUntil: "load" })
    expect(record).toHaveBeenCalledWith(instance.page, { format: "mp4", width: 2400, height: 1260, duration: 20 })
    expect(instance.page.screenshot).not.toHaveBeenCalled()
    expect(response.headers.get("Content-Type")).toBe("video/mp4")
    expect(await response.text()).toBe("mp4-bytes")
  })

  it("draws a smaller resolution at that size, keeping the page's layout", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar@480p.png" })

    expect(instance.page.setViewport).toHaveBeenCalledWith({ width: 1280, height: 720, deviceScaleFactor: 1 })
    expect(instance.page.screenshot).toHaveBeenCalledWith({ clip: { width: 1280, height: 720, x: 0, y: 0, scale: 854 / 1280 } })
  })

  it("gives each resolution its standard size", async () => {
    const sizes = {}

    for (const resolution of ["180p", "240p", "360p", "480p", "720p", "1080p", "1440p", "2160p", "4k"]) {
      vi.mocked(record).mockClear()
      await browser.fetch({ url: `https://example.com/screenshot/foo/${resolution}@${resolution}.mp4` })

      const { width, height } = vi.mocked(record).mock.calls[0][1]

      sizes[resolution] = `${width}x${height}`
    }

    expect(sizes).toEqual({
      "180p": "320x180",
      "240p": "426x240",
      "360p": "640x360",
      "480p": "854x480",
      "720p": "1280x720",
      "1080p": "1920x1080",
      "1440p": "2560x1440",
      "2160p": "3840x2160",
      "4k": "3840x2160",
    })
  })

  it("records a smaller resolution at that size", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/1200x630/duration=3s/foo/bar@360p.mp4" })

    expect(instance.page.setViewport).toHaveBeenCalledWith({ width: 1200, height: 630, deviceScaleFactor: 1 })
    expect(record).toHaveBeenCalledWith(instance.page, {
      format: "mp4",
      width: 686,
      height: 360,
      duration: 3,
      clip: { x: 0, y: 0, width: 1200, height: 630, scale: 686 / 1200 },
    })
  })

  it("renders a larger resolution at a higher pixel density", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar@1080p.mp4" })

    expect(instance.page.setViewport).toHaveBeenCalledWith({ width: 1280, height: 720, deviceScaleFactor: 1.5 })
    expect(record).toHaveBeenCalledWith(instance.page, { format: "mp4", width: 1920, height: 1080, duration: 5, clip: undefined })
  })

  it("treats 4k as 2160p", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar@4k.png" })

    expect(instance.page.setViewport).toHaveBeenCalledWith({ width: 1280, height: 720, deviceScaleFactor: 3 })
  })

  it("records a YouTube video from its watch page, without the site's access headers", async () => {
    env.CF_ACCESS_CLIENT_ID = "client-id"
    env.CF_ACCESS_CLIENT_SECRET = "client-secret"
    env.QUERY_PARAMS = "screenshot=true"
    vi.mocked(record).mockResolvedValue("webp-bytes")

    const response = await browser.fetch({ url: "https://example.com/screenshots/320x180/duration=3s,start=1m12s/youtube/_TcEfYlW4PA.webp" })

    expect(instance.page.createCDPSession).not.toHaveBeenCalled()
    expect(instance.page.goto).toHaveBeenCalledWith("https://www.youtube.com/watch?v=_TcEfYlW4PA&t=72s&hl=en", {
      waitUntil: "domcontentloaded",
    })
    expect(cue).toHaveBeenCalledWith(instance.page, { id: "_TcEfYlW4PA", start: 72 })
    expect(instance.page.waitForNetworkIdle).not.toHaveBeenCalled()
    expect(record).toHaveBeenCalledWith(instance.page, { format: "webp", width: 320, height: 180, duration: 3 })
    expect(await response.text()).toBe("webp-bytes")
  })

  it("cues a YouTube still to the first frame, and leaves a recording to pick its start", async () => {
    await browser.fetch({ url: "https://example.com/screenshots/youtube/_TcEfYlW4PA.jpg" })

    expect(cue).toHaveBeenLastCalledWith(instance.page, { id: "_TcEfYlW4PA", start: 0 })

    await browser.fetch({ url: "https://example.com/screenshots/youtube/_TcEfYlW4PA.mp4" })

    expect(cue).toHaveBeenLastCalledWith(instance.page, { id: "_TcEfYlW4PA", start: null })
  })

  describe("YouTube thumbnails", () => {
    const url = (rest) => ({ url: `https://example.com/screenshots/${rest}` })
    const thumbnail = (file, options = "") => url(`source=thumbnail${options}/youtu.be/_TcEfYlW4PA${file}`)

    beforeEach(() => {
      vi.mocked(findPreview).mockResolvedValue("preview-bytes")
      vi.mocked(picture).mockResolvedValue({ image: "picture-bytes", full: true })
    })

    afterEach(() => {
      vi.mocked(findPreview).mockResolvedValue(null)
    })

    it("serves YouTube's own WebP untouched without a browser", async () => {
      for (const request of [url("320x180/source=thumbnail/youtu.be/_TcEfYlW4PA.webp"), thumbnail("@180p.webp")]) {
        const response = await browser.fetch(request)

        expect(await response.text()).toBe("preview-bytes")
        expect(response.headers.get("Content-Type")).toBe("image/webp")
      }

      expect(findPreview).toHaveBeenCalledWith("_TcEfYlW4PA")
      expect(env.SCREENSHOTS.put).toHaveBeenCalledWith("example.com/youtu.be/_TcEfYlW4PA-thumbnail-320x180.webp", "preview-bytes")
      expect(puppeteer.launch).not.toHaveBeenCalled()
    })

    it("converts it for other formats, at its own size", async () => {
      const response = await browser.fetch(thumbnail(".gif"))

      expect(await response.text()).toBe("converted-bytes")
      expect(convert).toHaveBeenCalledWith(instance.page, "preview-bytes", { format: "gif", width: 320, height: 180 })
      expect(instance.page.goto).not.toHaveBeenCalled()
      expect(record).not.toHaveBeenCalled()
    })

    it("converts it for another size, or with anything changed", async () => {
      await browser.fetch(thumbnail("@480p.mp4"))

      expect(convert).toHaveBeenLastCalledWith(instance.page, "preview-bytes", { format: "mp4", width: 854, height: 480 })

      await browser.fetch(thumbnail(".webp", ",duration=6s,effect=crt"))

      expect(convert).toHaveBeenLastCalledWith(instance.page, "preview-bytes", {
        format: "webp",
        width: 320,
        height: 180,
        duration: 6,
        effect: "crt",
      })
    })

    it("serves YouTube's own WebP without a size", async () => {
      const response = await browser.fetch(thumbnail(".webp"))

      expect(await response.text()).toBe("preview-bytes")
      expect(puppeteer.launch).not.toHaveBeenCalled()
    })

    it("ignores options that only change a page or a recording", async () => {
      await browser.fetch(thumbnail("@180p.webp", ",start=1m,theme=dark,scroll=a,contrast=more,motion=no-preference"))

      expect(env.SCREENSHOTS.put).toHaveBeenCalledWith("example.com/youtu.be/_TcEfYlW4PA-thumbnail@180p.webp", "preview-bytes")
    })

    it("passes on YouTube's full still JPEG without a browser", async () => {
      const response = await browser.fetch(thumbnail(".jpg"))

      expect(await response.text()).toBe("picture-bytes")
      expect(picture).toHaveBeenCalledWith("_TcEfYlW4PA")
      expect(findPreview).not.toHaveBeenCalled()
      expect(puppeteer.launch).not.toHaveBeenCalled()
      expect(env.SCREENSHOTS.put).toHaveBeenCalledWith("example.com/youtu.be/_TcEfYlW4PA-thumbnail.jpg", "picture-bytes")
    })

    it("draws stills for a PNG, another size or quality, or a small picture", async () => {
      expect(await (await browser.fetch(thumbnail(""))).text()).toBe("drawn-bytes")
      expect(poster).toHaveBeenLastCalledWith(instance.page, "picture-bytes", { format: "png", width: 1280, height: 720, quality: 80 })

      await browser.fetch(thumbnail("@480p.jpg"))

      expect(poster).toHaveBeenLastCalledWith(instance.page, "picture-bytes", { format: "jpg", width: 854, height: 480, quality: 80 })

      await browser.fetch(thumbnail(".jpg", ",quality=50"))

      expect(poster).toHaveBeenLastCalledWith(instance.page, "picture-bytes", { format: "jpg", width: 1280, height: 720, quality: 50 })

      vi.mocked(picture).mockResolvedValue({ image: "small-bytes", full: false })
      await browser.fetch(thumbnail(".jpg"))

      expect(poster).toHaveBeenLastCalledWith(instance.page, "small-bytes", { format: "jpg", width: 1280, height: 720, quality: 80 })
      expect(instance.page.goto).not.toHaveBeenCalled()
    })

    it("returns an uncached 404 without one, rather than recording", async () => {
      vi.mocked(findPreview).mockResolvedValue(null)
      vi.mocked(picture).mockResolvedValue(null)

      for (const file of [".webp", ".jpg"]) {
        const response = await browser.fetch(thumbnail(file))

        expect(response.status).toBe(404)
        expect(response.headers.get("Cache-Control")).toBe("no-store")
      }

      expect(puppeteer.launch).not.toHaveBeenCalled()
      expect(env.SCREENSHOTS.put).not.toHaveBeenCalled()
    })

    it("records the video otherwise, with the usual defaults", async () => {
      for (const file of ["youtu.be/_TcEfYlW4PA.webp", "source=video/youtu.be/_TcEfYlW4PA.webp"]) {
        await browser.fetch(url(file))

        expect(record).toHaveBeenLastCalledWith(instance.page, { format: "webp", width: 1280, height: 720, duration: 5 })
      }

      expect(findPreview).not.toHaveBeenCalled()
      expect(env.SCREENSHOTS.put.mock.calls.map(([key]) => key)).toEqual(Array(2).fill("example.com/youtu.be/_TcEfYlW4PA.webp"))
    })
  })

  it("tries YouTube again in a fresh context when it refuses", async () => {
    instance.page.goto.mockResolvedValueOnce({ ok: () => false, status: () => 400 })
    vi.mocked(cue).mockRejectedValueOnce(Object.assign(new Error("YouTube: An error occurred"), { retry: true }))

    const response = await browser.fetch({ url: "https://example.com/screenshots/youtube/_TcEfYlW4PA" })

    expect(cue).toHaveBeenCalledTimes(2)
    expect(instance.createBrowserContext).toHaveBeenCalledTimes(3)
    expect(instance.context.close).toHaveBeenCalledTimes(3)
    expect(await response.text()).toBe("png-bytes")
  })

  it("gives up on YouTube after three refusals", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(cue).mockRejectedValue(Object.assign(new Error("YouTube: An error occurred"), { retry: true }))

    const response = await browser.fetch({ url: "https://example.com/screenshots/youtube/_TcEfYlW4PA" })

    expect(cue).toHaveBeenCalledTimes(3)
    expect(response.status).toBe(500)
    expect(await response.text()).toBe("Failed to render page: YouTube: An error occurred")
    vi.mocked(cue).mockReset()
    error.mockRestore()
  })

  it("records YouTube videos named by YouTube's own links", async () => {
    for (const link of ["youtu.be/_TcEfYlW4PA", "youtube.com/shorts/_TcEfYlW4PA", "www.youtube.com/watch/_TcEfYlW4PA"]) {
      await browser.fetch({ url: `https://example.com/screenshots/start=1m15s/${link}` })
    }

    expect(instance.page.goto.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("https://www.youtube.com/watch?v=_TcEfYlW4PA&t=75s&hl=en"))
  })

  it("returns a 404 for a YouTube path without a video", async () => {
    const response = await browser.fetch({ url: "https://example.com/screenshots/youtube/@allin" })

    expect(response.status).toBe(404)
    expect(puppeteer.launch).not.toHaveBeenCalled()
  })

  it("screenshots domains listed in EXTERNAL_DOMAINS without the site's access headers or query params", async () => {
    env.EXTERNAL_DOMAINS = "example.org, news.example.net"
    env.CF_ACCESS_CLIENT_ID = "client-id"
    env.CF_ACCESS_CLIENT_SECRET = "client-secret"
    env.QUERY_PARAMS = "screenshot=true"

    await browser.fetch({ url: "https://example.com/screenshots/news.example.net/story?id=1" })

    expect(instance.page.goto).toHaveBeenCalledWith("https://news.example.net/story?id=1", { waitUntil: "load" })
    expect(instance.page.session.send).not.toHaveBeenCalledWith("Fetch.enable", expect.anything())

    await browser.fetch({ url: "https://example.com/screenshots/example.org" })

    expect(instance.page.goto).toHaveBeenCalledWith("https://example.org/", { waitUntil: "load" })
  })

  it("never treats the site's root as an external domain", async () => {
    env.EXTERNAL_DOMAINS = "example.org,"

    await browser.fetch({ url: "https://example.com/screenshots/" })

    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/", { waitUntil: "load" })
  })

  it("treats an unlisted domain as a path on the site", async () => {
    await browser.fetch({ url: "https://example.com/screenshots/example.org/foo" })

    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/example.org/foo", { waitUntil: "load" })
  })

  it("records a GIF for five seconds by default", async () => {
    vi.mocked(record).mockResolvedValue("gif-bytes")

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.gif" })

    expect(record).toHaveBeenCalledWith(instance.page, { format: "gif", width: 1280, height: 720, duration: 5 })
    expect(response.headers.get("Content-Type")).toBe("image/gif")
  })
  it("records an animated WebP", async () => {
    vi.mocked(record).mockResolvedValue("webp-bytes")

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.webp" })

    expect(record).toHaveBeenCalledWith(instance.page, { format: "webp", width: 1280, height: 720, duration: 5 })
    expect(response.headers.get("Content-Type")).toBe("image/webp")
  })

  it("records with an effect", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/effect=glitch/foo/bar.mp4" })

    expect(record).toHaveBeenCalledWith(instance.page, expect.objectContaining({ effect: "glitch" }))
  })

  it("scrolls to each stop while recording", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/1200x630/duration=8s,scroll=2026;2000px;0px/foo/bar@480p.mp4" })

    expect(instance.page.setViewport).toHaveBeenCalledWith({ width: 1200, height: 630, deviceScaleFactor: 1 })
    expect(record).toHaveBeenCalledWith(instance.page, expect.objectContaining({ duration: 8, scroll: ["2026", "2000px", "0px"] }))
  })

  it("records at the requested frame rate and quality", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/fps=8,quality=60/foo/bar.webp" })

    expect(record).toHaveBeenCalledWith(instance.page, expect.objectContaining({ format: "webp", fps: 8, quality: 60 }))
  })

  it("records at the requested speed", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/speed=2x/foo/bar.webp" })

    expect(record).toHaveBeenCalledWith(instance.page, expect.objectContaining({ speed: 2 }))
  })

  it("emulates the requested media type and features", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/media=print,theme=dark,contrast=less,motion=reduce/foo/bar.png" })

    expect(instance.page.session.send).toHaveBeenCalledWith("Emulation.setEmulatedMedia", {
      media: "print",
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "prefers-contrast", value: "less" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    })
    expect(instance.page.session.send.mock.invocationCallOrder[0]).toBeLessThan(instance.page.goto.mock.invocationCallOrder[0])
  })

  it("emulates features without changing the media type", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/theme=dark/foo/bar.mp4" })

    expect(instance.page.session.send).toHaveBeenCalledWith("Emulation.setEmulatedMedia", {
      media: "",
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    })
  })

  it("reduces motion for stills by default, to catch the page settled", async () => {
    for (const url of ["foo/bar.png", "foo/bar.pdf"]) {
      instance.page.session.send.mockClear()

      await browser.fetch({ url: `https://example.com/screenshot/${url}` })

      expect(instance.page.session.send).toHaveBeenCalledWith("Emulation.setEmulatedMedia", {
        media: "",
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      })
    }
  })

  it("lets stills opt out of reduced motion", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/motion=no-preference/foo/bar.png" })

    expect(instance.page.session.send).toHaveBeenCalledWith("Emulation.setEmulatedMedia", {
      media: "",
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    })
  })

  it("leaves media alone for videos when none is requested", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.mp4" })

    expect(instance.page.createCDPSession).not.toHaveBeenCalled()
  })

  it("returns a 404 for a start on anything but a YouTube video", async () => {
    const response = await browser.fetch({ url: "https://example.com/screenshot/start=5s/foo/bar.mp4" })

    expect(response.status).toBe(404)
    expect(puppeteer.launch).not.toHaveBeenCalled()
  })

  it("merges the environment's QUERY_PARAMS with the URL's own query string", async () => {
    env.QUERY_PARAMS = "?utm=test"

    await browser.fetch({
      url: "https://example.com/screenshot/foo/bar.png?dark=on",
    })

    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/foo/bar?dark=on&utm=test", { waitUntil: "load" })
  })

  it("uses only the environment's QUERY_PARAMS when the URL has no query string", async () => {
    env.QUERY_PARAMS = "?utm=test"

    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/foo/bar?utm=test", { waitUntil: "load" })
  })

  it("screenshots the homepage for /home, keeping the query string", async () => {
    env.QUERY_PARAMS = "?utm=test"

    await browser.fetch({ url: "https://example.com/screenshot/home.png?dark=on" })

    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/?dark=on&utm=test", { waitUntil: "load" })
  })

  it("does not rewrite nested home paths", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/home.png" })

    expect(instance.page.goto).toHaveBeenCalledWith("https://example.com/foo/home", { waitUntil: "load" })
  })

  it("sends CF Access headers to the site only when configured", async () => {
    env.CF_ACCESS_CLIENT_ID = "client-id"
    env.CF_ACCESS_CLIENT_SECRET = "client-secret"

    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    const { session } = instance.page
    const [event, paused] = session.on.mock.calls[0]

    expect(event).toBe("Fetch.requestPaused")
    expect(session.send).toHaveBeenCalledWith("Fetch.enable", { patterns: [{ urlPattern: "https://example.com/*" }] })

    session.send.mockRejectedValueOnce(new Error("Invalid InterceptionId"))
    paused({ requestId: "1", request: { headers: { Accept: "text/css" } } })

    expect(session.send).toHaveBeenLastCalledWith("Fetch.continueRequest", {
      requestId: "1",
      headers: [
        { name: "Accept", value: "text/css" },
        { name: "CF-Access-Client-Id", value: "client-id" },
        { name: "CF-Access-Client-Secret", value: "client-secret" },
      ],
    })
  })

  it("reuses an already-connected browser instead of relaunching", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(puppeteer.launch).toHaveBeenCalledTimes(1)
  })

  it("relaunches when the existing browser is no longer connected", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })
    instance.connected = false
    puppeteer.launch.mockResolvedValueOnce(createMockBrowserInstance())

    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(puppeteer.launch).toHaveBeenCalledTimes(2)
  })

  it("launches one browser for requests that arrive while it launches", async () => {
    await Promise.all([
      browser.fetch({ url: "https://example.com/screenshot/foo/one.png" }),
      browser.fetch({ url: "https://example.com/screenshot/foo/two.png" }),
    ])

    expect(puppeteer.launch).toHaveBeenCalledTimes(1)
  })

  it("tries again once in a new browser when the browser dies", async () => {
    const replacement = createMockBrowserInstance()
    puppeteer.launch.mockResolvedValueOnce(instance).mockResolvedValueOnce(replacement)
    instance.page.screenshot.mockImplementationOnce(async () => {
      instance.connected = false
      throw new Error("Protocol error: Connection closed.")
    })

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(puppeteer.launch).toHaveBeenCalledTimes(2)
    expect(await response.text()).toBe("png-bytes")
  })

  it("gives up when the browser dies twice", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const replacement = createMockBrowserInstance()
    puppeteer.launch.mockResolvedValueOnce(instance).mockResolvedValueOnce(replacement)
    for (const dying of [instance, replacement]) {
      dying.page.screenshot.mockImplementationOnce(async () => {
        dying.connected = false
        throw new Error("Protocol error: Connection closed.")
      })
    }

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(response.status).toBe(500)
    expect(await response.text()).toBe("Failed to render page: Protocol error: Connection closed.")
    error.mockRestore()
  })

  it("records one video at a time, while screenshots go straight through", async () => {
    let finish
    vi.mocked(record).mockClear().mockResolvedValue("video-bytes")
    vi.mocked(record).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve("first-bytes")
        }),
    )

    const first = browser.fetch({ url: "https://example.com/screenshot/foo/one.mp4" })
    const second = browser.fetch({ url: "https://example.com/screenshot/foo/two.mp4" })

    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(1))
    expect(await (await browser.fetch({ url: "https://example.com/screenshot/foo/three.png" })).text()).toBe("png-bytes")
    expect(record).toHaveBeenCalledTimes(1)

    finish()

    expect(await (await first).text()).toBe("first-bytes")
    expect(await (await second).text()).toBe("video-bytes")
    expect(record).toHaveBeenCalledTimes(2)
  })

  it("slows a screenshot's animation frames before the page loads", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(instance.page.evaluateOnNewDocument).toHaveBeenCalledWith("throttle-source")
    expect(instance.page.evaluateOnNewDocument.mock.invocationCallOrder[0]).toBeLessThan(instance.page.goto.mock.invocationCallOrder[0])
    expect(prepare).not.toHaveBeenCalled()
  })

  it("renders three pages at a time, starting the rest as each one finishes", async () => {
    const finishes = []
    instance.page.screenshot.mockImplementation(() => new Promise((resolve) => finishes.push(() => resolve("png-bytes"))))

    const responses = [1, 2, 3, 4, 5].map((n) => browser.fetch({ url: `https://example.com/screenshot/foo/${n}.png` }))

    await vi.waitFor(() => expect(instance.page.screenshot).toHaveBeenCalledTimes(3))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(instance.page.screenshot).toHaveBeenCalledTimes(3)

    finishes[0]()

    await vi.waitFor(() => expect(instance.page.screenshot).toHaveBeenCalledTimes(4))

    for (let i = 1; i < 4; i++) {
      finishes[i]()
    }

    await vi.waitFor(() => expect(instance.page.screenshot).toHaveBeenCalledTimes(5))
    finishes[4]()

    expect(await Promise.all(responses.map(async (response) => (await response).status))).toEqual([200, 200, 200, 200, 200])
    expect(browser.rendering).toBe(0)
  })

  it("moves on to the next recording when one fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(record).mockResolvedValue("video-bytes").mockRejectedValueOnce(new Error("boom"))

    const [first, second] = await Promise.all([
      browser.fetch({ url: "https://example.com/screenshot/foo/one.mp4" }),
      browser.fetch({ url: "https://example.com/screenshot/foo/two.mp4" }),
    ])

    expect(first.status).toBe(500)
    expect(await second.text()).toBe("video-bytes")
    error.mockRestore()
  })

  it("returns a 500 when launching the browser fails", async () => {
    puppeteer.launch.mockRejectedValue(new Error("boom"))

    const response = await browser.fetch({
      url: "https://example.com/screenshot/foo/bar.png",
    })

    expect(response.status).toBe(500)
    expect(await response.text()).toBe("Failed to launch browser: boom")
  })

  it("returns a 429 when the launch failure message mentions 429", async () => {
    puppeteer.launch.mockRejectedValue(new Error("429 Too Many Requests"))

    const response = await browser.fetch({
      url: "https://example.com/screenshot/foo/bar.png",
    })

    expect(response.status).toBe(429)
    expect(response.headers.get("Retry-After")).toBe("60")
    expect(await response.text()).toContain("rate limit exceeded")
  })

  it("returns a 429 when the launch failure message mentions a rate limit", async () => {
    puppeteer.launch.mockRejectedValue(new Error("Rate limit hit, slow down"))

    const response = await browser.fetch({
      url: "https://example.com/screenshot/foo/bar.png",
    })

    expect(response.status).toBe(429)
  })

  it("treats a missing error message as a generic failure", async () => {
    const response = await browser.error("Failed to launch browser")

    expect(response.status).toBe(500)
    expect(response.headers.get("Retry-After")).toBeNull()
    expect(await response.text()).toBe("Failed to launch browser: undefined")
  })
})

describe("Browser with a browser of its own", () => {
  let env
  let browser
  let instance
  let socket

  function createSocket() {
    const listeners = {}

    return {
      accept: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      addEventListener: vi.fn((type, listener) => {
        listeners[type] = listener
      }),
      emit: (type, event) => listeners[type](event),
    }
  }

  beforeEach(() => {
    env = createEnv({ BROWSER_URL: "https://brave.example.com", CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "secret" })
    instance = createMockBrowserInstance()
    instance.disconnect = vi.fn().mockResolvedValue(undefined)
    socket = createSocket()
    puppeteer.connect.mockReset()
    puppeteer.connect.mockResolvedValue(instance)
    puppeteer.launch.mockReset()
    puppeteer.launch.mockResolvedValue(createMockBrowserInstance())
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) =>
        String(url).endsWith("/json/version")
          ? new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc" }))
          : { status: 101, webSocket: socket },
      ),
    )
    browser = new Browser({ storage: createStorage() }, env)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("renders in the browser at BROWSER_URL, getting through Access", async () => {
    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })
    const access = { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret" }

    expect(await response.text()).toBe("png-bytes")
    expect(fetch).toHaveBeenCalledWith(new URL("https://brave.example.com/json/version"), { headers: access, redirect: "manual" })
    expect(fetch).toHaveBeenCalledWith(new URL("https://brave.example.com/devtools/browser/abc"), {
      headers: { ...access, Upgrade: "websocket" },
    })
    expect(socket.accept).toHaveBeenCalled()
    expect(puppeteer.launch).not.toHaveBeenCalled()
    expect(instance.page.screenshot).toHaveBeenCalled()
  })

  it("passes messages between puppeteer and the browser", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })
    const { transport } = puppeteer.connect.mock.calls[0][0]
    transport.onmessage = vi.fn()
    transport.onclose = vi.fn()

    transport.send("to the browser")
    socket.emit("message", { data: "from the browser" })
    transport.close()
    socket.emit("close")

    expect(socket.send).toHaveBeenCalledWith("to the browser")
    expect(transport.onmessage).toHaveBeenCalledWith("from the browser")
    expect(socket.close).toHaveBeenCalled()
    expect(transport.onclose).toHaveBeenCalled()
  })

  it("ignores the browser's messages until puppeteer listens", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(() => socket.emit("message", { data: "early" })).not.toThrow()
    expect(() => socket.emit("close")).not.toThrow()
  })

  it("connects without Access headers when there's no service token", async () => {
    browser.env = createEnv({ BROWSER_URL: "https://brave.example.com" })

    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(fetch).toHaveBeenCalledWith(new URL("https://brave.example.com/json/version"), { headers: {}, redirect: "manual" })
  })

  it("falls back to Browser Rendering when Access turns it away", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    fetch.mockResolvedValueOnce(new Response(null, { status: 302 }))

    const response = await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(response.status).toBe(200)
    expect(puppeteer.launch).toHaveBeenCalledWith(env.MYBROWSER, { keep_alive: 600000, lab: true })
    expect(error).toHaveBeenCalledWith("Using Browser Rendering, since https://brave.example.com can't be reached:", "https://brave.example.com answered 302")
    error.mockRestore()
  })

  it("falls back to Browser Rendering when the browser won't open a connection", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    fetch.mockImplementation(async (url) =>
      String(url).endsWith("/json/version")
        ? new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc" }))
        : { status: 502 },
    )

    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    expect(puppeteer.launch).toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(
      "Using Browser Rendering, since https://brave.example.com can't be reached:",
      "https://brave.example.com refused the connection with 502",
    )
    error.mockRestore()
  })

  it("disconnects from its own browser once idle rather than closing it", async () => {
    await browser.fetch({ url: "https://example.com/screenshot/foo/bar.png" })

    await browser.alarm()

    expect(instance.disconnect).toHaveBeenCalled()
    expect(instance.close).not.toHaveBeenCalled()
    expect(browser.browser).toBeNull()
  })
})

describe("Browser.alarm", () => {
  let browser

  beforeEach(() => {
    const env = createEnv()
    const state = { storage: createStorage() }
    browser = new Browser(state, env)
  })

  it("leaves the browser open while a screenshot is in progress", async () => {
    browser.pending = 1
    browser.browser = { close: vi.fn().mockResolvedValue(undefined) }

    await browser.alarm()

    expect(browser.browser.close).not.toHaveBeenCalled()
  })

  it("does nothing without an active browser", async () => {
    await browser.alarm()

    expect(browser.browser).toBeUndefined()
  })

  it("closes the browser once idle", async () => {
    browser.browser = { close: vi.fn().mockResolvedValue(undefined) }
    const closeMock = browser.browser.close

    await browser.alarm()

    expect(closeMock).toHaveBeenCalled()
    expect(browser.browser).toBeNull()
  })

  it("swallows errors when closing the browser during cleanup", async () => {
    browser.browser = { close: vi.fn().mockRejectedValue(new Error("close failed")) }

    await expect(browser.alarm()).resolves.toBeUndefined()
    expect(browser.browser).toBeNull()
  })
})
