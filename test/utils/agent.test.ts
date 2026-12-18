import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createProxyAgent, resolveDefaultProxy } from "@/utils/agent";
import { runProcess } from "@/utils/process";

vi.mock("@/utils/process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/utils/process")>();
    return {
        ...actual,
        runProcess: vi.fn<typeof actual.runProcess>(),
    };
});

const PROXY_ENV_KEYS = ["NO_PROXY", "ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY"] as const;
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
}

function createRegistryOutput(entries: readonly [name: string, type: string, value: string][]): string {
    return [
        "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        ...entries.map(([name, type, value]) => `    ${name}    ${type}    ${value}`),
    ].join("\r\n");
}

beforeEach(() => {
    vi.mocked(runProcess).mockReset();
    for (const key of PROXY_ENV_KEYS) {
        vi.stubEnv(key, "");
    }
});

afterEach(() => {
    vi.unstubAllEnvs();
    if (originalPlatform) {
        Object.defineProperty(process, "platform", originalPlatform);
    }
});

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
});

describe("resolveDefaultProxy", () => {
    test("returns undefined when NO_PROXY is set", async () => {
        vi.stubEnv("NO_PROXY", "1");
        vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:8080");
        setPlatform("win32");

        await expect(resolveDefaultProxy()).resolves.toBeUndefined();
        expect(runProcess).not.toHaveBeenCalled();
    });

    test("prefers environment variables over Windows system proxy and normalizes bare HTTP addresses", async () => {
        setPlatform("win32");
        vi.stubEnv("HTTP_PROXY", "127.0.0.1:8080");

        await expect(resolveDefaultProxy()).resolves.toBe("http://127.0.0.1:8080");
        expect(runProcess).not.toHaveBeenCalled();

        setPlatform("linux");
        vi.stubEnv("ALL_PROXY", "socks5://127.0.0.1:1080");
        vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:8080");

        await expect(resolveDefaultProxy()).resolves.toBe("socks5h://127.0.0.1:1080");
    });

    test("reads enabled Windows system proxy settings and ignores disabled or unreadable entries", async () => {
        setPlatform("win32");

        vi.mocked(runProcess).mockResolvedValueOnce({
            exitCode: 0,
            signal: null,
            stdout: createRegistryOutput([
                ["ProxyEnable", "REG_DWORD", "0x1"],
                ["ProxyServer", "REG_SZ", "socks=127.0.0.1:1080"],
            ]),
            stderr: "",
        });
        await expect(resolveDefaultProxy()).resolves.toBe("socks5h://127.0.0.1:1080");

        vi.mocked(runProcess).mockResolvedValueOnce({
            exitCode: 0,
            signal: null,
            stdout: createRegistryOutput([
                ["ProxyEnable", "REG_DWORD", "0x1"],
                ["ProxyServer", "REG_SZ", "127.0.0.1:7890"],
            ]),
            stderr: "",
        });
        await expect(resolveDefaultProxy()).resolves.toBe("http://127.0.0.1:7890");

        vi.mocked(runProcess).mockResolvedValueOnce({
            exitCode: 0,
            signal: null,
            stdout: createRegistryOutput([
                ["ProxyEnable", "REG_DWORD", "0x0"],
                ["ProxyServer", "REG_SZ", "127.0.0.1:7890"],
            ]),
            stderr: "",
        });
        await expect(resolveDefaultProxy()).resolves.toBeUndefined();

        vi.mocked(runProcess).mockResolvedValueOnce({
            exitCode: 1,
            signal: null,
            stdout: "",
            stderr: "reg.exe failed",
        });
        await expect(resolveDefaultProxy()).resolves.toBeUndefined();

        vi.mocked(runProcess).mockReset();
        setPlatform("linux");
        await expect(resolveDefaultProxy()).resolves.toBeUndefined();
        expect(runProcess).not.toHaveBeenCalled();
    });
});
