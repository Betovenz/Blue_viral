(function () {
  if (window.__BLUE_VIRAL_GROK_GENERATOR__) return;
  window.__BLUE_VIRAL_GROK_GENERATOR__ = true;

  function callEngine(jobId, payload) {
    return new Promise((resolve, reject) => {
      const id = `bv-grok-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        callback(value);
      };
      const onMessage = (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.__tbGrok !== "evt" || data.id !== id) return;
        if (data.event) {
          try {
            chrome.runtime.sendMessage({
              type: "blueviral.grok.progress",
              jobId,
              event: data.event,
            });
          } catch {}
          return;
        }
        if (!data.done) return;
        if (data.error) finish(reject, new Error(String(data.error)));
        else finish(resolve, data.result || {});
      };
      const timer = setTimeout(() => finish(reject, new Error("Grok generation timed out")), 7 * 60 * 1000);
      window.addEventListener("message", onMessage);
      window.postMessage({
        __tbGrok: "cmd",
        id,
        media: payload.sourceImageDataUrl ? "external_image_video" : "image_video",
        statsig: payload.statsig || null,
        opts: {
          prompt: payload.imagePrompt,
          promptVideo: payload.videoPrompt || payload.imagePrompt,
          sourceImageDataUrl: payload.sourceImageDataUrl || "",
          aspect: payload.aspect || "9:16",
          videoLength: Number(payload.durationSeconds || 10),
          resolution: payload.resolution || "720p",
        },
      }, "*");
    });
  }

  function engineReady() {
    return new Promise((resolve) => {
      const id = `bv-grok-ping-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const onMessage = (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (data?.__tbGrok !== "evt" || data.id !== id) return;
        cleanup();
        resolve(true);
      };
      const cleanup = () => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
      };
      const timer = setTimeout(() => { cleanup(); resolve(false); }, 3_000);
      window.addEventListener("message", onMessage);
      window.postMessage({ __tbGrok: "cmd", id, ping: true }, "*");
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "blueviral.grok.generate") return;
    (async () => {
      if (!(await engineReady())) {
        throw new Error("Grok API engine is not ready; reload the grok.com tab after reloading the Extension");
      }
      const result = await callEngine(message.jobId, message);
      if (!result?.videoUrl) throw new Error("Grok returned no video URL");
      return {
        ok: true,
        videoUrl: String(result.videoUrl),
        videoId: String(result.videoId || ""),
        postId: String(result.postId || ""),
        imagePostId: String(result.imagePostId || ""),
        durationSeconds: Number(message.durationSeconds || 10),
        resolution: String(message.resolution || "720p"),
        aspect: String(message.aspect || "9:16"),
      };
    })().then(sendResponse).catch((error) => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : "Grok generation failed",
    }));
    return true;
  });
})();
