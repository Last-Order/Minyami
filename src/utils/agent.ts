import { execFile } from "child_process";
import type { Agent } from "http";
import * as path from "path";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import logger from "./log";

const WINDOWS_INTERNET_SETTINGS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const REGISTRY_ITEM_PATTERN = /^(.*?)\s+(REG_(?:SZ|MULTI_SZ|EXPAND_SZ|DWORD|QWORD|BINARY|NONE))\s+([^\s].*)$/;

export interface CreateProxyAgentOptions {
    /** Treat a proxy server without a protocol prefix as SOCKS5 for backward compatibility. */
    readonly allowNonPrefixSocksProxy?: boolean;
}

export interface ResolveDefaultProxyOptions {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly readWindowsSettings?: () => Promise<ReadonlyMap<string, string>>;
}

export function parseWindowsInternetSettings(output: string): ReadonlyMap<string, string> {
    const values = new Map<string, string>();
    for (const rawLine of output.split(/\r?\n/)) {
        const match = REGISTRY_ITEM_PATTERN.exec(rawLine.trim());
        if (match) {
            values.set(match[1].trim(), match[3]);
        }
    }
    return values;
}

const readWindowsInternetSettings = (): Promise<ReadonlyMap<string, string>> => {
    const windowsDirectory = process.env.SystemRoot || process.env.windir;
    const executable = windowsDirectory ? path.join(windowsDirectory, "System32", "reg.exe") : "reg.exe";
    return new Promise((resolve, reject) => {
        // REG receives the key as one argument; a shell would make spaces in the key and future values unsafe.
        execFile(
            executable,
            ["QUERY", WINDOWS_INTERNET_SETTINGS_KEY],
            { encoding: "utf8", windowsHide: true },
            (error, stdout) => {
                if (error) {
                    reject(error);
                    return;
                }
                resolve(parseWindowsInternetSettings(stdout));
            },
        );
    });
};

class InvalidProxyServerError extends Error {}

function parseProxyAddress(proxy: string, pattern: RegExp): [host: string, port: string] {
    const match = pattern.exec(proxy);
    const host = match?.[1];
    const port = match?.[2];
    if (!host || !port) {
        throw new InvalidProxyServerError("Proxy server invalid.");
    }
    return [host, port];
}

function normalizeProxySpec(proxy: string, allowNonPrefixSocksProxy: boolean): { kind: "http" | "socks"; url: string } {
    if (!proxy) {
        throw new InvalidProxyServerError("Proxy server invalid.");
    }
    if (proxy.startsWith("http://") || proxy.startsWith("https://")) {
        return { kind: "http", url: proxy };
    }
    if (proxy.startsWith("socks")) {
        if (proxy.startsWith("socks4")) {
            throw new InvalidProxyServerError("Socks4 is not supported. Please use HTTP or Socks5 proxy.");
        }
        const [host, port] = parseProxyAddress(proxy, /^socks(?:5h?)?[:：]\/\/(.+)[:：](\d+)$/);
        return { kind: "socks", url: `socks5h://${host}:${port}` };
    }
    if (allowNonPrefixSocksProxy && !proxy.match(/\//)) {
        // For compatibility, treat an explicit bare host:port proxy as SOCKS5.
        const [host, port] = parseProxyAddress(proxy, /^(.+)[:：](\d+)$/);
        return { kind: "socks", url: `socks5h://${host}:${port}` };
    }
    if (proxy.includes(":")) {
        // Treat an environment or system bare host:port proxy as HTTP.
        const [host, port] = parseProxyAddress(proxy, /^(.+)[:：](\d+)$/);
        return { kind: "http", url: `http://${host}:${port}` };
    }
    throw new InvalidProxyServerError("Proxy server invalid.");
}

export function createProxyAgent(proxy: string, options: CreateProxyAgentOptions = {}): Agent {
    const resolved = normalizeProxySpec(proxy, Boolean(options.allowNonPrefixSocksProxy));
    if (resolved.kind === "socks") {
        logger.debug(`Socks5 Proxy set: ${resolved.url}`);
        return new SocksProxyAgent(resolved.url, { keepAlive: true });
    }
    logger.debug(`HTTP/HTTPS Proxy set: ${resolved.url}`);
    return new HttpsProxyAgent(resolved.url, { keepAlive: true });
}

/**
 * Resolves a default proxy URL from environment variables or Windows system settings.
 * Environment variables take precedence over Windows system settings; NO_PROXY disables both.
 */
export async function resolveDefaultProxy(options: ResolveDefaultProxyOptions = {}): Promise<string | undefined> {
    const env = options.env ?? process.env;
    if (env.NO_PROXY) {
        return undefined;
    }

    const envProxy = env.ALL_PROXY || env.HTTP_PROXY || env.HTTPS_PROXY;
    if (envProxy) {
        // Normalize env proxy with HTTP default for bare host:port so downstream agent creation preserves env semantics.
        return normalizeProxySpec(envProxy, false).url;
    }

    const platform = options.platform ?? process.platform;
    if (platform !== "win32") {
        return undefined;
    }

    try {
        const readSettings = options.readWindowsSettings ?? readWindowsInternetSettings;
        const values = await readSettings();
        const proxyServer = values.get("ProxyServer");
        const isProxyEnable = values.get("ProxyEnable") === "0x1";
        if (!isProxyEnable || !proxyServer) {
            return undefined;
        }
        const candidate = proxyServer.startsWith("socks=")
            ? proxyServer.replace("socks=", "socks5://")
            : proxyServer.includes("://")
              ? proxyServer
              : `http://${proxyServer}`;
        return normalizeProxySpec(candidate, false).url;
    } catch {
        // Unreadable or unsupported Windows registry proxy settings are ignored rather than failing startup.
        return undefined;
    }
}
