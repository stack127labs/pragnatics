// The Umami address as the add form sends it. The API reads it the same way
// (packages/sync/src/setup.ts, umamiUrl and withScheme).

/** A host on this machine or the local network: it gets http:// when no scheme is typed. */
export function localHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[")) {
    const v6 = h.slice(1, -1);
    return v6 === "::1" || v6 === "::" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168)
    );
  }
  return !h.includes(".") || /\.(localhost|local|lan|internal|home\.arpa)$/.test(h);
}

/**
 * The Umami address as typed, without a trailing slash, with https:// when no
 * scheme is given (http:// for a local address such as localhost:3000).
 */
export function umamiAddress(text: string): string {
  const url = text.trim().replace(/\/+$/, "");
  // Something that starts like a scheme ("http:/x") stays as typed, so the
  // check refuses it rather than reading "http" as the host.
  if (!url || /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(url)) return url;
  const authority = url.split(/[/?#]/)[0] ?? "";
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  const host = hostPort.startsWith("[")
    ? hostPort.slice(0, hostPort.indexOf("]") + 1)
    : (hostPort.split(":")[0] ?? "");
  return `${host && localHost(host) ? "http" : "https"}://${url}`;
}

/** Umami Cloud's app or API address (cloud.umami.is, api.umami.is). */
export function isUmamiCloud(text: string): boolean {
  try {
    const host = new URL(umamiAddress(text)).hostname.toLowerCase();
    return host === "cloud.umami.is" || host === "api.umami.is";
  } catch {
    return false;
  }
}
