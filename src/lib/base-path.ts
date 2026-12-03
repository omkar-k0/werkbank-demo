// The path the app is served under. Empty in development; the public
// demo is built with NEXT_PUBLIC_BASE_PATH=/werkbank so it can live at omkarkhadilkar.dev/werkbank.
// Next adds it to <Link> and redirect() by itself; everything else (fetch, window.location,
// plain <a>/<form>, cookie paths, absolute URLs) goes through withBase.
export const BASE_PATH = (process.env.NEXT_PUBLIC_BASE_PATH ?? "").replace(/\/+$/, "");

export const withBase = (path: string) => `${BASE_PATH}${path}`;
