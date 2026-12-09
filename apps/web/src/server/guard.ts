import { randomBytes, timingSafeEqual } from "node:crypto";
import { CSP_HEADER } from "./assets.ts";

/**
 * The local-only hardening of `rip4 --web` (slice 17, D31). The server binds to
 * loopback, and every request must:
 * - name this server exactly in `Host` (no other name, so DNS rebinding fails);
 * - come from this server's own origin when the browser says where it comes
 *   from (`Origin`, `Sec-Fetch-Site`); state-changing requests and the socket
 *   must say so;
 * - carry the run's cookie, which only the key printed by `rip4 --web` buys.
 * The key travels in the URL fragment (never sent to a server or a log) and is
 * exchanged once per browser for an `HttpOnly; SameSite=Strict` cookie.
 */
export class Guard {
  readonly key: string;
  readonly origin: string;
  readonly host: string;
  /** Cookies are shared between ports of one host, so the name carries the port. */
  readonly cookieName: string;
  readonly #key: Buffer;

  constructor(
    readonly port: number,
    key = randomBytes(32).toString("base64url"),
  ) {
    this.key = key;
    this.#key = Buffer.from(key);
    this.host = `127.0.0.1:${port}`;
    this.origin = `http://${this.host}`;
    this.cookieName = `rip4-${port}`;
  }

  /** The address to open: the page plus the key in its fragment. */
  get url() {
    return `${this.origin}/#key=${this.key}`;
  }

  /**
   * Why a request is refused before anything else is looked at, or undefined.
   * `strict` requests (the API, the key exchange, the socket) must name their
   * origin; a plain page or asset load may leave it out, as browsers do.
   */
  refuse(req: Request, strict: boolean): string | undefined {
    if (req.headers.get("host") !== this.host) return "host";
    const origin = req.headers.get("origin");
    if (origin === null ? strict : origin !== this.origin) return "origin";
    const site = req.headers.get("sec-fetch-site");
    if (site !== null && site !== "same-origin" && !(site === "none" && !strict)) return "site";
    return undefined;
  }

  /** Whether the request carries this run's cookie. */
  admitted(req: Request): boolean {
    const header = req.headers.get("cookie");
    if (!header) return false;
    for (const part of header.split(";")) {
      const at = part.indexOf("=");
      if (at < 0 || part.slice(0, at).trim() !== this.cookieName) continue;
      if (this.matches(part.slice(at + 1).trim())) return true;
    }
    return false;
  }

  /** Whether `value` is this run's key, compared in constant time. */
  matches(value: unknown): boolean {
    if (typeof value !== "string" || value.length > 128) return false;
    const given = Buffer.from(value);
    return given.length === this.#key.length && timingSafeEqual(given, this.#key);
  }

  /** The cookie the key buys: the key itself, for this server's path only. */
  cookie(): string {
    return `${this.cookieName}=${this.key}; HttpOnly; SameSite=Strict; Path=/`;
  }
}

/** Security headers for the unlock page and its script, the same as for assets. */
const HEADERS = {
  "Content-Security-Policy": CSP_HEADER,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cache-Control": "no-store",
};

/**
 * The page served without the cookie: it moves the key from the fragment into
 * the cookie and loads the UI. It holds nothing else, so a page that reached
 * the server without the key learns nothing from it.
 */
export function unlockPage(): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>rip4</title>
  </head>
  <body>
    <p id="message">Opening rip4…</p>
    <script src="/unlock.js"></script>
  </body>
</html>
`,
    { headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8" } },
  );
}

const UNLOCK = `const message = document.getElementById("message");
function unlock() {
  const key = new URLSearchParams(location.hash.slice(1)).get("key");
  history.replaceState(null, "", "/");
  if (!key) {
    message.textContent =
      "Open the address that rip4 --web printed: it carries the key for this run.";
    return;
  }
  message.textContent = "Opening rip4…";
  fetch("/session", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  }).then(
    (response) => {
      if (response.ok) location.replace("/");
      else message.textContent = "That key is not valid for this rip4 run. Open the address it printed.";
    },
    () => (message.textContent = "rip4 is not running. Start rip4 --web again."),
  );
}
// Pasting the printed address over this page changes only its fragment.
addEventListener("hashchange", unlock);
unlock();
`;

export function unlockScript(): Response {
  return new Response(UNLOCK, {
    headers: { ...HEADERS, "Content-Type": "text/javascript; charset=utf-8" },
  });
}
