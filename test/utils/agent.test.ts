import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { describe, expect, test, vi } from "vitest";
import { createProxyAgent, parseWindowsInternetSettings, resolveDefaultProxy } from "@/utils/agent";

describe("createProxyAgent", () => {
    test("creates agents for supported proxy address forms", () => {
        expect(createProxyAgent("http://127.0.0.1:8080")).toBeInstanceOf(HttpsProxyAgent);
        expect(createProxyAgent("socks5://127.0.0.1:1080")).toBeInstanceOf(SocksProxyAgent);
        expect(createProxyAgent("127.0.0.1:1080", { allowNonPrefixSocksProxy: true })).toBeInstanceOf(SocksProxyAgent);
        expect(createProxyAgent("127.0.0.1:8080")).toBeInstanceOf(HttpsProxyAgent);
    });

    test("rejects incomplete proxy addresses", () => {
        expect(() => createProxyAgent("socks5://127.0.0.1")).toThrow("Proxy server invalid.");
        expect(() => createProxyAgent("127.0.0.1:", { allowNonPrefixSocksProxy: true })).toThrow(
            "Proxy server invalid.",
        );
    });

    test("parses Windows Internet Settings registry output", () => {
        const values = parseWindowsInternetSettings(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    socks=127.0.0.1:1080
        `);

        expect(values.get("ProxyEnable")).toBe("0x1");
        expect(values.get("ProxyServer")).toBe("socks=127.0.0.1:1080");
    });
});

describe("resolveDefaultProxy", () => {
    test("returns undefined when NO_PROXY is set", async () => {
        const readWindowsSettings = vi.fn();

        await expect(
            resolveDefaultProxy({
                env: { NO_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:8080" },
                platform: "win32",
                readWindowsSettings,
            }),
        ).resolves.toBeUndefined();
        expect(readWindowsSettings).not.toHaveBeenCalled();
    });

    test("prefers environment variables over Windows system proxy and normalizes bare HTTP addresses", async () => {
        const readWindowsSettings = vi.fn().mockResolvedValue(
            new Map([
                ["ProxyEnable", "0x1"],
                ["ProxyServer", "127.0.0.1:7890"],
            ]),
        );

        await expect(
            resolveDefaultProxy({
                env: { HTTP_PROXY: "127.0.0.1:8080" },
                platform: "win32",
                readWindowsSettings,
            }),
        ).resolves.toBe("http://127.0.0.1:8080");
        expect(readWindowsSettings).not.toHaveBeenCalled();

        await expect(
            resolveDefaultProxy({
                env: { ALL_PROXY: "socks5://127.0.0.1:1080", HTTP_PROXY: "http://127.0.0.1:8080" },
                platform: "linux",
            }),
        ).resolves.toBe("socks5h://127.0.0.1:1080");
    });

    test("reads enabled Windows system proxy settings and ignores disabled or unreadable entries", async () => {
        await expect(
            resolveDefaultProxy({
                env: {},
                platform: "win32",
                readWindowsSettings: async () =>
                    new Map([
                        ["ProxyEnable", "0x1"],
                        ["ProxyServer", "socks=127.0.0.1:1080"],
                    ]),
            }),
        ).resolves.toBe("socks5h://127.0.0.1:1080");

        await expect(
            resolveDefaultProxy({
                env: {},
                platform: "win32",
                readWindowsSettings: async () =>
                    new Map([
                        ["ProxyEnable", "0x1"],
                        ["ProxyServer", "127.0.0.1:7890"],
                    ]),
            }),
        ).resolves.toBe("http://127.0.0.1:7890");

        await expect(
            resolveDefaultProxy({
                env: {},
                platform: "win32",
                readWindowsSettings: async () =>
                    new Map([
                        ["ProxyEnable", "0x0"],
                        ["ProxyServer", "127.0.0.1:7890"],
                    ]),
            }),
        ).resolves.toBeUndefined();

        await expect(
            resolveDefaultProxy({
                env: {},
                platform: "win32",
                readWindowsSettings: async () => {
                    throw new Error("reg.exe failed");
                },
            }),
        ).resolves.toBeUndefined();

        const nonWindowsReader = vi.fn();
        await expect(
            resolveDefaultProxy({
                env: {},
                platform: "linux",
                readWindowsSettings: nonWindowsReader,
            }),
        ).resolves.toBeUndefined();
        expect(nonWindowsReader).not.toHaveBeenCalled();
    });
});
