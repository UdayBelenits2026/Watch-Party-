declare global {
  interface Window { onYouTubeIframeAPIReady?: () => void; }
}

let loading: Promise<typeof YT> | undefined;

export function loadYouTube(): Promise<typeof YT> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (loading) return loading;
  loading = new Promise<typeof YT>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    const previous = window.onYouTubeIframeAPIReady;
    let timer = 0;

    function finish(success: boolean): void {
      window.clearTimeout(timer);
      if (window.onYouTubeIframeAPIReady === ready) window.onYouTubeIframeAPIReady = previous;
      script.onerror = null;
      if (success) {
        resolve(window.YT);
      } else {
        script.remove();
        loading = undefined;
        reject(new Error('YouTube could not load. Check your connection or reload the page.'));
      }
    }

    function ready(): void {
      finish(!!window.YT?.Player);
      previous?.();
    }

    window.onYouTubeIframeAPIReady = ready;
    script.onerror = () => finish(false);
    timer = window.setTimeout(() => finish(false), 15_000);
    document.head.append(script);
  });
  return loading;
}
