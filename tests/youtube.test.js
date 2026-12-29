import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { allowed, cue, picture, poster, preview, youtube } from "../src/youtube.js"

// Workers have these, Node doesn't
beforeEach(() => {
  vi.stubGlobal("caches", { default: { match: vi.fn(), put: vi.fn() } })
})

describe("allowed", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const channel = (path) => Response.json({ title: "A title", author_url: `https://www.youtube.com${path}` })
  const id = "UC2oxfL-9kL1MiwuYWohaIdQ"

  it("asks nothing when no channels are listed", async () => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)

    for (const setting of [undefined, "", " , ", "@"]) {
      expect(await allowed("_TcEfYlW4PA", setting)).toBe(false)
    }

    expect(fetch).not.toHaveBeenCalled()
  })

  it("matches handles with or without the @, ignoring case and spaces", async () => {
    for (const setting of ["@ValleySignal, @allin", "allin,valleysignal", " @VALLEYSIGNAL "]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(channel("/@ValleySignal")))

      expect(await allowed("_TcEfYlW4PA", setting)).toBe(true)
    }
  })

  it("turns other channels away, including ones with part of a listed handle", async () => {
    for (const path of ["/@allin", "/@ValleySignal2", "/@Valley", "/user/ValleySignal", "/c/ValleySignal", `/channel/${id}`]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(channel(path)))

      expect(await allowed("_TcEfYlW4PA", "@ValleySignal")).toBe(false)
    }
  })

  it("matches a channel without a handle by its ID, which a handle can't pass for", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(channel(`/channel/${id}`)))
    expect(await allowed("_TcEfYlW4PA", id)).toBe(true)

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(channel(`/@${id}`)))
    expect(await allowed("_TcEfYlW4PA", id)).toBe(false)
  })

  it("matches handles in other alphabets", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(channel("/@caf%C3%A9")))

    expect(await allowed("_TcEfYlW4PA", "@Café")).toBe(true)
  })

  it("keeps what YouTube says about a video, and checks it against the list each time", async () => {
    const fetch = vi.fn().mockResolvedValue(channel("/@allin"))
    vi.stubGlobal("fetch", fetch)

    expect(await allowed("_TcEfYlW4PA", "allin")).toBe(true)

    const [url, stored] = caches.default.put.mock.calls[0]
    expect(url).toBe("https://www.youtube.com/oembed?format=json&url=https://youtu.be/_TcEfYlW4PA")
    expect(stored.headers.get("Cache-Control")).toBe("public, max-age=86400")

    caches.default.match.mockImplementation(async () => stored.clone())

    expect(await allowed("_TcEfYlW4PA", "allin")).toBe(true)
    expect(await allowed("_TcEfYlW4PA", "valleysignal")).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("turns away a video YouTube won't describe, without remembering that", async () => {
    for (const response of [new Response("Unauthorized", { status: 401 }), Response.json({})]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))

      expect(await allowed("_TcEfYlW4PA", "allin")).toBe(false)
    }

    expect(caches.default.put).toHaveBeenCalledTimes(1)
  })

  it("turns videos away when YouTube can't be reached", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))

    expect(await allowed("_TcEfYlW4PA", "allin")).toBe(false)
    expect(error).toHaveBeenCalledWith("Failed to find the channel of _TcEfYlW4PA: offline")
    error.mockRestore()
  })
})

describe("youtube", () => {
  it("links to the watch page at the requested second", () => {
    const video = youtube("/_TcEfYlW4PA", "72s")

    expect(video.start).toBe(72)
    expect(video.url).toBe("https://www.youtube.com/watch?v=_TcEfYlW4PA&t=72s&hl=en")
  })

  it("reads the time in hours, minutes and seconds", () => {
    expect(youtube("/_TcEfYlW4PA", "75s").start).toBe(75)
    expect(youtube("/_TcEfYlW4PA", "1m15s").start).toBe(75)
    expect(youtube("/_TcEfYlW4PA", "2m").start).toBe(120)
    expect(youtube("/_TcEfYlW4PA", "1h2m3s").start).toBe(3723)
  })

  it("leaves the start open without a time", () => {
    expect(youtube("/_TcEfYlW4PA").start).toBeNull()
  })

  it("finds the video under the paths YouTube links to it by", () => {
    for (const path of ["/watch/_TcEfYlW4PA", "/shorts/_TcEfYlW4PA", "/embed/_TcEfYlW4PA", "/live/_TcEfYlW4PA"]) {
      expect(youtube(path).url).toBe("https://www.youtube.com/watch?v=_TcEfYlW4PA&t=0s&hl=en")
    }
  })

  it("ignores paths without a video", () => {
    expect(youtube("/")).toBeNull()
    expect(youtube("/too-short")).toBeNull()
    expect(youtube("/_TcEfYlW4PA/more")).toBeNull()
    expect(youtube("/@allin")).toBeNull()
    expect(youtube("/playlist/_TcEfYlW4PA")).toBeNull()
  })
})

describe("preview", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const address = "https://i.ytimg.com/an_webp/_TcEfYlW4PA/mqdefault_6s.webp?du=3000\\u0026sqp=abc\\u0026rs=def"
  const results = `{"other":"https://i.ytimg.com/an_webp/AAAAAAAAAAA/mqdefault_6s.webp?rs=x","movingThumbnailDetails":{"url":"${address}"}}`

  // Answers each request with the next response in line
  function stubFetch(...responses) {
    const fetch = vi.fn()

    for (const response of responses) {
      fetch.mockResolvedValueOnce(response)
    }

    vi.stubGlobal("fetch", fetch)

    return () => fetch.mock.calls.map(([url]) => url)
  }

  it("finds the video's own preview in a search for its ID", async () => {
    const urls = stubFetch(new Response(results), new Response("webp-bytes"))

    const bytes = await preview("_TcEfYlW4PA")

    expect(new TextDecoder().decode(bytes)).toBe("webp-bytes")
    expect(urls()).toEqual([
      "https://www.youtube.com/results?search_query=%22_TcEfYlW4PA%22&hl=en",
      "https://i.ytimg.com/an_webp/_TcEfYlW4PA/mqdefault_6s.webp?du=3000&sqp=abc&rs=def",
    ])
  })

  it("searches for the title when the ID doesn't turn it up", async () => {
    const urls = stubFetch(new Response("{}"), Response.json({ title: "Jensen & friends" }), new Response(results), new Response("webp-bytes"))

    expect(await preview("_TcEfYlW4PA")).not.toBeNull()
    expect(urls()[2]).toBe("https://www.youtube.com/results?search_query=Jensen%20%26%20friends&hl=en")
  })

  it("has none when neither search gives one", async () => {
    stubFetch(new Response("{}"), Response.json({ title: "A title" }), new Response("{}"))

    expect(await preview("_TcEfYlW4PA")).toBeNull()
  })

  it("has none for a video YouTube won't name", async () => {
    const urls = stubFetch(new Response("{}"), new Response("Not Found", { status: 404 }))

    expect(await preview("_TcEfYlW4PA")).toBeNull()
    expect(urls()).toHaveLength(2)
  })

  it("has none when the file can't be fetched", async () => {
    stubFetch(new Response(results), new Response(null, { status: 404 }))

    expect(await preview("_TcEfYlW4PA")).toBeNull()
  })

  it("has none when YouTube can't be reached", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))

    expect(await preview("_TcEfYlW4PA")).toBeNull()
    expect(error).toHaveBeenCalledWith("Failed to find a preview of _TcEfYlW4PA: offline")
  })
})

describe("picture", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const text = ({ image, full }) => [new TextDecoder().decode(image), full]

  it("takes the full size thumbnail", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("max-bytes")))

    expect(text(await picture("_TcEfYlW4PA"))).toEqual(["max-bytes", true])
    expect(fetch).toHaveBeenCalledWith("https://i.ytimg.com/vi/_TcEfYlW4PA/maxresdefault.jpg", expect.anything())
  })

  it("falls back to the smaller one without it", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status: 404 }))
        .mockResolvedValue(new Response("hq-bytes")),
    )

    expect(text(await picture("_TcEfYlW4PA"))).toEqual(["hq-bytes", false])
    expect(fetch).toHaveBeenLastCalledWith("https://i.ytimg.com/vi/_TcEfYlW4PA/hqdefault.jpg", expect.anything())
  })

  it("has none when it can't be fetched, rather than settling for the smaller one", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 500 })))

    expect(await picture("_TcEfYlW4PA")).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("has none when YouTube can't be reached", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))

    expect(await picture("_TcEfYlW4PA")).toBeNull()
    expect(error).toHaveBeenCalledWith("Failed to find the thumbnail of _TcEfYlW4PA: offline")
  })
})

describe("poster", () => {
  const createPage = () => ({ setViewport: vi.fn(), setContent: vi.fn(), screenshot: vi.fn().mockResolvedValue("drawn") })

  it("draws the picture cropped to 16:9 at the size asked for", async () => {
    const page = createPage()

    expect(await poster(page, new TextEncoder().encode("jpeg"), { format: "jpg", width: 854, height: 480, quality: 60 })).toBe("drawn")
    expect(page.setViewport).toHaveBeenCalledWith({ width: 854, height: 480 })
    expect(page.setContent).toHaveBeenCalledWith(expect.stringContaining("aspect-ratio: 16 / 9; object-fit: cover"))
    expect(page.setContent).toHaveBeenCalledWith(expect.stringContaining(`data:image/jpeg;base64,${btoa("jpeg")}`))
    expect(page.screenshot).toHaveBeenCalledWith({ type: "jpeg", quality: 60 })
  })

  it("takes a PNG without a quality", async () => {
    const page = createPage()

    await poster(page, new Uint8Array(), { format: "png", width: 1280, height: 720, quality: 80 })

    expect(page.screenshot).toHaveBeenCalledWith({})
  })
})

describe("cue", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function createPlayer({ error, states }) {
    const video = {
      readyState: 0,
      currentTime: 0,
      pause: vi.fn(),
      addEventListener: vi.fn((_event, resolve) => resolve()),
    }
    const head = { append: vi.fn() }
    let poll = 0

    const body = { append: vi.fn() }

    vi.stubGlobal("document", {
      body,
      head,
      createElement: () => ({}),
      querySelector: (selector) => {
        const state = states[Math.min(poll, states.length - 1)]

        if (selector === ".ytp-error") {
          return error ? { innerText: ` ${error} ` } : null
        }

        if (selector === "video") {
          poll++
          Object.assign(video, state.video)

          return state.video ? video : null
        }

        return state.advert ? {} : null
      },
    })

    return { video, body, head, page: { evaluate: (fn, ...args) => fn(...args) } }
  }

  it("waits out ads, then pauses on the start frame with only the video on the page", async () => {
    vi.useFakeTimers()
    const { video, body, head, page } = createPlayer({
      states: [{}, { video: { readyState: 4, currentTime: 1 }, advert: true }, { video: { readyState: 4, currentTime: 2 } }],
    })

    const cued = cue(page, { id: "_TcEfYlW4PA", start: 72 })
    await vi.advanceTimersByTimeAsync(300)
    await cued

    expect(video.pause).toHaveBeenCalled()
    expect(video.currentTime).toBe(72)
    expect(head.append).toHaveBeenCalledWith({ textContent: expect.stringContaining("body > :not(video) { display: none !important }") })
    expect(body.append).toHaveBeenCalledWith(video)
  })

  it("loads the video again 10% of the way in without a start", async () => {
    const { video, page } = createPlayer({ states: [{ video: { readyState: 4, currentTime: 1, duration: 605 } }] })
    page.goto = vi.fn()

    await cue(page, { id: "_TcEfYlW4PA", start: null })

    expect(page.goto).toHaveBeenCalledWith("https://www.youtube.com/watch?v=_TcEfYlW4PA&t=60s&hl=en", { waitUntil: "domcontentloaded" })
    expect(video.currentTime).toBe(60)
    expect(video.pause).toHaveBeenCalledTimes(1)
  })

  it("holds a live stream where it is, as it has no length", async () => {
    const { video, body, page } = createPlayer({ states: [{ video: { readyState: 4, currentTime: 1, duration: Number.POSITIVE_INFINITY } }] })

    await cue(page, { id: "_TcEfYlW4PA", start: null })

    expect(video.pause).toHaveBeenCalled()
    expect(video.addEventListener).not.toHaveBeenCalled()
    expect(body.append).toHaveBeenCalledWith(video)
  })

  it("reports the player's refusal as worth another attempt", async () => {
    const { page } = createPlayer({ error: "An error occurred", states: [{}] })

    const error = await cue(page, { id: "_TcEfYlW4PA", start: 0 }).catch((error) => error)

    expect(error.message).toBe("YouTube: An error occurred")
    expect(error.retry).toBe(true)
  })

  it("treats a video that never starts as refused, so it is tried again", async () => {
    vi.useFakeTimers()
    const { page } = createPlayer({ states: [{ video: { readyState: 1, currentTime: 0 } }] })

    const cued = cue(page, { id: "_TcEfYlW4PA", start: 0 }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(31 * 1000)
    const error = await cued

    expect(error.message).toBe("YouTube: Video did not start")
    expect(error.retry).toBe(true)
  })
})
