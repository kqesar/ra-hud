/**
 * Where RetroAchievements is: the real site, or a stand-in on this machine.
 *
 * `RA_SERVER` exists for the integration tests (`src/e2e/`), which run the real
 * daemon against a fake server; nobody sets it in production. Both APIs are
 * built on it -- the web API's `/API/…` and Connect's `/dorequest.php`, which
 * carries the Connect token -- so it only accepts https, or plain http to the
 * loopback interface: a typo must not be able to send the token in clear text
 * to another host. Validated again at boot with the rest of the configuration
 * (`src/config.ts`), where a bad value stops the daemon with the others.
 */

export const DEFAULT_RA_SERVER = "https://retroachievements.org";

/** The origin to use, or an Error saying why the value is refused. */
export function parseRaServer(value: string | undefined): string | Error {
  if (value === undefined || value === "") return DEFAULT_RA_SERVER;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return new Error(`RA_SERVER is not a URL: ${value}`);
  }
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")) return url.origin;
  return new Error("RA_SERVER must be https, or http to 127.0.0.1 / localhost");
}

const parsed = parseRaServer(process.env.RA_SERVER);

/** Read once: every module building a RetroAchievements URL starts from it. */
export const RA_SERVER = parsed instanceof Error ? DEFAULT_RA_SERVER : parsed;
