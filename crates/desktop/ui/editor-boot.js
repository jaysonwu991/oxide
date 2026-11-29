// Monaco is loaded on first use so launch does not parse the loader, stylesheet
// or language runtime the reader may never open. Everything stays local.
(() => {
  let loader = null;
  let loading = null;

  const loadLoader = () => {
    if (typeof globalThis.require?.config === "function") return Promise.resolve();
    if (loader) return loader;
    loader = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = new URL("vendor/monaco/vs/loader.js", document.baseURI).href;
      script.onload = () => {
        if (typeof globalThis.require?.config === "function") resolve();
        else reject(new Error("Monaco's loader loaded without a configurator."));
      };
      script.onerror = () => reject(new Error("Monaco's loader did not start."));
      document.head.appendChild(script);
    });
    return loader;
  };

  const stylesReady = () => {
    if (typeof document.querySelectorAll !== "function") return Promise.resolve();
    const url = new URL("vendor/monaco/vs/editor/editor.main.css", document.baseURI).href;
    const stylesheet = [...document.querySelectorAll('link[rel="stylesheet"]')]
      .find((node) => node.href === url);
    if (!stylesheet || stylesheet.sheet) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      stylesheet.addEventListener("load", done, { once: true });
      stylesheet.addEventListener("error", done, { once: true });
    });
  };

  globalThis.oxideLoadMonaco = () => {
    if (loading) return loading;
    loading = (async () => {
      await loadLoader();
      const loader = globalThis.require;
      if (typeof loader?.config !== "function") {
        throw new Error("Monaco's loader did not start.");
      }
      const vs = new URL("vendor/monaco/vs", document.baseURI).toString().replace(/\/$/, "");
      loader.config({ paths: { vs } });
      return new Promise((resolve, reject) => {
        loader(
          ["vs/editor/editor.main"],
          () => {
            const loaded = globalThis.monaco;
            if (loaded?.editor) stylesReady().then(() => resolve(loaded));
            else reject(new Error("Monaco loaded without an editor."));
          },
          reject,
        );
      });
    })();
    return loading;
  };
})();
