const PLAYER_TIMEOUT = 30 * 1000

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
  return { url: `https://www.youtube.com/watch?v=${id}&t=${start ?? 0}s&hl=en`, start }
}

// Wait out any ad, then hold the video paused on the start frame, filling the page with everything else hidden. Without
// a start, that's 10% of the way in, past any intro
export async function cue(page, start) {
  const refusal = await page.evaluate(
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
          video.pause()
          // A live stream has no length to take a tenth of
          video.currentTime = start ?? (Number.isFinite(video.duration) ? video.duration / 10 : 0)
          await new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }))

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

  // YouTube turns away some requests from data centres at random, so another attempt may well get through
  if (refusal) {
    throw Object.assign(new Error(`YouTube: ${refusal}`), { retry: true })
  }
}
