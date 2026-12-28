;(() => {
  const real = {
    now: performance.now.bind(performance),
    dateNow: Date.now,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    setTimeout: window.setTimeout.bind(window),
  }
  const origin = real.now()
  const epoch = real.dateNow()
  const timers = new Map()
  const frames = new Map()
  let now = 0
  let id = 0
  let frozen = false

  const call = (fn, args) => {
    try {
      typeof fn === "function" ? fn(...args) : Function(fn)()
    } catch (error) {
      console.error(error)
    }
  }

  const run = (target, paint = true) => {
    // Capped so a zero-delay interval can't spin forever
    for (let fired = 0; fired < 10000; fired++) {
      let next

      for (const entry of timers) {
        if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) {
          next = entry
        }
      }

      if (!next) {
        break
      }

      const [key, timer] = next

      now = Math.max(now, timer.at)

      if (timer.interval === undefined) {
        timers.delete(key)
      } else {
        timer.at += Math.max(timer.interval, 1)
      }

      call(timer.fn, timer.args)
    }

    now = target

    if (!paint) {
      return
    }

    const callbacks = [...frames.values()]

    frames.clear()

    for (const callback of callbacks) {
      call(callback, [origin + now])
    }
  }

  window.setTimeout = (fn, delay, ...args) => {
    timers.set(++id, { fn, args, at: now + (Number(delay) || 0) })

    return id
  }

  window.setInterval = (fn, delay, ...args) => {
    timers.set(++id, { fn, args, at: now + (Number(delay) || 0), interval: Number(delay) || 0 })

    return id
  }

  window.clearTimeout = window.clearInterval = (key) => timers.delete(key)

  window.requestAnimationFrame = (callback) => {
    frames.set(++id, callback)

    return id
  }

  window.cancelAnimationFrame = (key) => frames.delete(key)

  performance.now = () => origin + now
  Date.now = () => epoch + now

  // Until recording starts, the page paints a few times a second rather than every frame, which leaves a browser without a
  // GPU enough time to load it when it draws something heavy like a WebGL globe
  let painted = -Infinity

  const tick = () => {
    if (!frozen) {
      const paint = real.now() - painted >= 200

      if (paint) {
        painted = real.now()
      }

      run(real.now() - origin, paint)
      real.requestAnimationFrame(tick)
    }
  }

  real.requestAnimationFrame(tick)

  window.__clock = {
    freeze() {
      frozen = true
    },

    // CSS animations and videos run on the real clock, so pause and seek them
    advance(ms) {
      run(now + ms)

      window.__videos ??= new Map()

      const seeks = [...document.querySelectorAll("video")]
        .filter((video) => video.readyState >= 1)
        .map((video) => {
          if (!window.__videos.has(video)) {
            window.__videos.set(video, video.currentTime - now / 1000)
          }

          video.pause()

          const time = window.__videos.get(video) + now / 1000

          if (Math.abs(video.currentTime - time) < 0.001) {
            return null
          }

          video.currentTime = time

          // A seek that never lands should not hold up the recording
          return Promise.race([
            new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true })),
            new Promise((resolve) => real.setTimeout(resolve, 5000)),
          ])
        })

      window.__animations ??= new Map()

      for (const animation of document.getAnimations()) {
        if (!window.__animations.has(animation)) {
          window.__animations.set(animation, now - (animation.currentTime ?? 0))
          animation.pause()
        }

        animation.currentTime = now - window.__animations.get(animation)
      }

      return Promise.all(seeks)
    },
  }
})()
