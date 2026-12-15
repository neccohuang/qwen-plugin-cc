// @ts-check
// Keeps web requests on the public internet. A page (or a model misled by one)
// must not be able to reach this computer, the local network or cloud metadata.
import dns from "node:dns";
import net from "node:net";

const v4 = new net.BlockList();
for (const [a, p] of /** @type {[string, number][]} */ ([
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
])) v4.addSubnet(a, p, "ipv4");

const v6Global = new net.BlockList();
v6Global.addSubnet("2000::", 3, "ipv6");
// Inside 2000::/3, but able to carry an IPv4 destination or not public.
const v6Special = new net.BlockList();
for (const [a, p] of /** @type {[string, number][]} */ ([["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]])) v6Special.addSubnet(a, p, "ipv6");

/** @param {string} ip */
export function isPublicAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return !v4.check(ip, "ipv4");
  if (family === 6) return v6Global.check(ip, "ipv6") && !v6Special.check(ip, "ipv6");
  return false;
}

/** @typedef {(ip: string) => boolean} AddressCheck */

/** Files that are only reachable by mistake. A stuck model may try to find them. */
const PRIVATE_PATH = /\/\.(env([.\-_][^/]*)?|git|svn|hg|ssh|aws|npmrc|netrc|htpasswd|htaccess)(\/|$)/i;

/**
 * Parse and check a URL. Host names are checked again at connect time.
 * @param {string} raw @param {AddressCheck} [allowed]
 */
export function checkWebUrl(raw, allowed = isPublicAddress) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`not a valid URL: ${String(raw).slice(0, 200)}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`only http and https URLs are supported, not ${u.protocol}`);
  if (u.username || u.password) throw new Error("URLs with credentials are not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !allowed(host)) throw new Error(`blocked: ${host} is not a public internet address`);
  if (PRIVATE_PATH.test(safeDecode(u.pathname))) throw new Error("blocked: this looks like a private file of the server (configuration, keys or version control), which is never opened");
  return u;
}

function safeDecode(/** @type {string} */ s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * dns.lookup replacement for http(s).request. The connection uses exactly the
 * addresses checked here, so a second DNS answer cannot redirect it.
 * @param {AddressCheck} [allowed]
 */
export function guardedLookup(allowed = isPublicAddress) {
  return (/** @type {string} */ host, /** @type {any} */ opts, /** @type {any} */ cb) => {
    dns.lookup(host, { ...opts, all: true }, (err, list) => {
      if (err) return cb(err);
      const addrs = /** @type {{address: string, family: number}[]} */ (/** @type {unknown} */ (list));
      const bad = addrs.find((a) => !allowed(a.address));
      if (bad || !addrs.length) return cb(new Error(`blocked: ${host} resolves to ${bad?.address ?? "nothing"}, which is not a public internet address`));
      if (opts?.all) cb(null, addrs);
      else cb(null, addrs[0].address, addrs[0].family);
    });
  };
}
