import { list } from "./support"

// A video never changes channel, so there's no need to ask about it every time
const DETAILS_TTL = 24 * 60 * 60
const PLAYER_TIMEOUT = 30 * 1000

// YouTube only puts previews in pages for desktop browsers, and asks visitors from Europe about cookies first without this
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  "Accept-Language": "en",
  Cookie: "SOCS=CAI",
}

// Seconds from a time like 75s or 1m15s
function seconds(time) {
  const { hours = 0, minutes = 0, seconds = 0 } = time.match(/^(?:(?<hours>\d+)h)?(?:(?<minutes>\d+)m)?(?:(?<seconds>\d+)s)?$/).groups

  return hours * 3600 + minutes * 60 + Number(seconds)
}

// The sites a YouTube video can be named by, e.g. youtu.be/<id> as YouTube's share button gives it
export const YOUTUBE_HOSTS = ["youtube", "youtu.be", "youtube.com", "www.youtube.com", "m.youtube.com"]

// A video's ID, bare or under the paths YouTube links to it by, e.g. /shorts/<id>
export function youtube(path, time) {
  const id = path.match(/^\/(?:(?:watch|shorts|embed|live)\/)?([\w-]{11})$/)?.[1]

  if (!id) {
    return null
  }

  const start = time ? seconds(time) : null

  // The watch page rather than the embed, which YouTube sends no video to from a server
  return { id, url: `https://www.youtube.com/watch?v=${id}&t=${start ?? 0}s&hl=en`, start }
}

// The preview's address is signed, and only given out in pages listing the video, so this searches for it
async function search(query, id) {
  const response = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en`, { headers: HEADERS })
  const url = (await response.text()).match(new RegExp(`https://i\\.ytimg\\.com/an_webp/${id}/[^"]+`))?.[0]

  // It's inside JSON, which escapes the &s
  return url?.replaceAll("\\u0026", "&")
}

// A video's title and channel URL, or null when YouTube won't say, as for private videos and ones that can't be embedded
async function details(id) {
  const url = `https://www.youtube.com/oembed?format=json&url=https://youtu.be/${id}`
  const cached = await caches.default.match(url)

  if (cached) {
    return await cached.json()
  }

  const response = await fetch(url, { headers: HEADERS })

  if (!response.ok) {
    return null
  }

  const { author_url, title } = await response.json()
  const found = { author_url, title }

  await caches.default.put(url, Response.json(found, { headers: { "Cache-Control": `public, max-age=${DETAILS_TTL}` } }))

  return found
}

// Whether a video is from one of the YOUTUBE_CHANNELS, listed by handle, or by ID for a channel without one. Nothing is
// when none are listed, or when YouTube can't be asked
export async function allowed(id, setting) {
  const channels = list(setting?.replaceAll("@", "").toLowerCase())

  if (!channels.length) {
    return false
  }

  try {
    const channel = (await details(id))?.author_url

    if (!channel) {
      return false
    }

    const path = decodeURIComponent(new URL(channel).pathname).toLowerCase()

    // An ID only matches a channel's ID, so that no one can get in by taking it as their handle
    return channels.some((entry) => path === (/^uc[\w-]{22}$/.test(entry) ? `/channel/${entry}` : `/@${entry}`))
  } catch (e) {
    console.error(`Failed to find the channel of ${id}: ${e.message}`)

    return false
  }
}

// The moving thumbnail YouTube shows on hover, a 320x180 animated WebP at 8 frames a second, or null when there's none.
// Searching for the ID doesn't always turn a video up, so its title is searched for too
export async function preview(id) {
  try {
    let url = await search(`"${id}"`, id)

    if (!url) {
      const name = (await details(id))?.title

      url = name && (await search(name, id))
    }

    const response = url ? await fetch(url, { headers: HEADERS }) : null

    return response?.ok ? new Uint8Array(await response.arrayBuffer()) : null
  } catch (e) {
    console.error(`Failed to find a preview of ${id}: ${e.message}`)

    return null
  }
}

// The still thumbnail YouTube shows for a video, or null when it can't be had. Only some videos have the full 1280x720
// one, and the rest a 480x360 one with black bars above and below
export async function picture(id) {
  try {
    let response = await fetch(`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`, { headers: HEADERS })
    const full = response.status !== 404

    if (!full) {
      response = await fetch(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`, { headers: HEADERS })
    }

    return response.ok ? { image: new Uint8Array(await response.arrayBuffer()), full } : null
  } catch (e) {
    console.error(`Failed to find the thumbnail of ${id}: ${e.message}`)

    return null
  }
}

// Draws a still thumbnail at another size or as a PNG. It's cropped to 16:9, which takes off any bars, then fitted in
export async function poster(page, image, { format, width, height, quality }) {
  await page.setViewport({ width, height })
  await page.setContent(
    '<body style="margin: 0; height: 100vh; display: grid; place-items: center; background: #000">' +
      `<img style="width: min(100vw, 100vh * 16 / 9); aspect-ratio: 16 / 9; object-fit: cover" src="data:image/jpeg;base64,${Buffer.from(image).toString("base64")}">`,
  )

  return await page.screenshot(format === "jpg" ? { type: "jpeg", quality } : {})
}

// Wait out any ad, then hold the video paused on the start frame, filling the page with everything else hidden. Without
// a start, that's 10% of the way in, past any intro
export async function cue(page, { id, start }) {
  const result = await page.evaluate(
    async (start, timeout) => {
      const deadline = performance.now() + timeout

      let video

      for (;;) {
        const error = document.querySelector(".ytp-error")
        video = document.querySelector("video")

        const advert = document.querySelector(".html5-video-player.ad-showing")

        if (error) {
          return error.innerText.trim()
        }

        if (video && !advert && video.readyState >= 3 && video.currentTime > 0) {
          // A live stream has no length to take a tenth of, so it's held wherever it is
          if (start === null && Number.isFinite(video.duration)) {
            return Math.floor(video.duration / 10)
          }

          video.pause()

          if (start !== null) {
            video.currentTime = start
            await new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }))
          }

          break
        }

        // A refused video doesn't always say so
        if (performance.now() > deadline) {
          return "Video did not start"
        }

        await new Promise((resolve) => setTimeout(resolve, 100))
      }

      // Moved out of the player, so nothing of YouTube's is around it or sizes it
      const style = document.createElement("style")

      style.textContent =
        "html, body { overflow: hidden !important; background: #000 !important } body > :not(video) { display: none !important } " +
        "body > video { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; object-fit: contain !important; z-index: 2147483647 !important }"
      document.head.append(style)
      document.body.append(video)
    },
    start,
    PLAYER_TIMEOUT,
  )

  // YouTube's player never fetches a seek past what it has buffered, so the page is loaded again from 10% in
  if (typeof result === "number") {
    const later = youtube(`/${id}`, `${result}s`)

    await page.goto(later.url, { waitUntil: "domcontentloaded" })

    return await cue(page, later)
  }

  // YouTube turns away some requests from data centres at random, so another attempt may well get through
  if (result) {
    throw Object.assign(new Error(`YouTube: ${result}`), { retry: true })
  }
}
