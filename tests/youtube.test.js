import { afterEach, describe, expect, it, vi } from "vitest"
import { cue, preview, youtube } from "../src/youtube.js"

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

    const cued = cue(page, 72)
    await vi.advanceTimersByTimeAsync(300)
    await cued

    expect(video.pause).toHaveBeenCalled()
    expect(video.currentTime).toBe(72)
    expect(head.append).toHaveBeenCalledWith({ textContent: expect.stringContaining("body > :not(video) { display: none !important }") })
    expect(body.append).toHaveBeenCalledWith(video)
  })

  it("starts 10% of the way in without a start", async () => {
    const { video, page } = createPlayer({ states: [{ video: { readyState: 4, currentTime: 1, duration: 600 } }] })

    await cue(page, null)

    expect(video.currentTime).toBe(60)
  })

  it("starts a live stream from the beginning, as it has no length", async () => {
    const { video, page } = createPlayer({ states: [{ video: { readyState: 4, currentTime: 1, duration: Number.POSITIVE_INFINITY } }] })

    await cue(page, null)

    expect(video.currentTime).toBe(0)
  })

  it("reports the player's refusal as worth another attempt", async () => {
    const { page } = createPlayer({ error: "An error occurred", states: [{}] })

    const error = await cue(page, 0).catch((error) => error)

    expect(error.message).toBe("YouTube: An error occurred")
    expect(error.retry).toBe(true)
  })

  it("treats a video that never starts as refused, so it is tried again", async () => {
    vi.useFakeTimers()
    const { page } = createPlayer({ states: [{ video: { readyState: 1, currentTime: 0 } }] })

    const cued = cue(page, 0).catch((error) => error)
    await vi.advanceTimersByTimeAsync(31 * 1000)
    const error = await cued

    expect(error.message).toBe("YouTube: Video did not start")
    expect(error.retry).toBe(true)
  })
})
