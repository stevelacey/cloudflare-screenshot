;(() => {
  // The page paints a few times a second rather than every frame, which leaves a browser without a GPU enough time to load
  // it when it draws something heavy like a WebGL globe. Animations still run on real time, they just skip frames
  const request = window.requestAnimationFrame.bind(window)
  const cancel = window.cancelAnimationFrame.bind(window)
  const setTimeout = window.setTimeout.bind(window)
  const clearTimeout = window.clearTimeout.bind(window)
  const frames = new Map()
  let painted = -Infinity

  window.requestAnimationFrame = (callback) => {
    // The worker waits for this to go quiet, which a map or globe does once it's drawn
    window.screenshotFrameRequested = performance.now()

    const id = setTimeout(
      () => {
        frames.set(
          id,
          request((time) => {
            frames.delete(id)
            painted = time
            callback(time)
          }),
        )
      },
      Math.max(0, painted + 200 - performance.now()),
    )

    return id
  }

  window.cancelAnimationFrame = (id) => {
    clearTimeout(id)
    cancel(frames.get(id))
    frames.delete(id)
  }
})()
