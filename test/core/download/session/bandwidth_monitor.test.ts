import { describe, expect, test, vi } from "vitest";
import { BandwidthMonitor } from "@/core/download/session/bandwidth_monitor";

function mockClock(initial = 0): { set(value: number): void } {
    let now = initial;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    return {
        set(value: number) {
            now = value;
        },
    };
}

describe("BandwidthMonitor", () => {
    test("aggregates completed chunks using elapsed time during startup", () => {
        const clock = mockClock(0);
        const monitor = new BandwidthMonitor();
        monitor.start();
        expect(monitor.bytesPerSecond()).toBe(0);

        clock.set(1_000);
        monitor.recordChunk({ bytes: 125_000, startedAt: 0, completedAt: 1_000 });
        monitor.recordChunk({ bytes: 250_000, startedAt: 0, completedAt: 1_000 });
        expect(monitor.bytesPerSecond()).toBe(375_000);

        clock.set(2_000);
        expect(monitor.bytesPerSecond()).toBe(187_500);
    });

    test("expires completed chunks from its five-second window and decays to zero while idle", () => {
        const clock = mockClock(0);
        const monitor = new BandwidthMonitor();
        monitor.start();
        clock.set(1_000);
        monitor.recordChunk({ bytes: 5_000_000, startedAt: 0, completedAt: 1_000 });
        clock.set(5_000);
        monitor.recordChunk({ bytes: 625_000, startedAt: 4_000, completedAt: 5_000 });

        clock.set(6_000);
        expect(monitor.bytesPerSecond()).toBe(125_000);
        clock.set(10_000);
        expect(monitor.bytesPerSecond()).toBe(0);
    });

    test("starts a fresh measurement without retaining earlier traffic or idle time", () => {
        const clock = mockClock(0);
        const monitor = new BandwidthMonitor();
        monitor.start();
        clock.set(1_000);
        monitor.recordChunk({ bytes: 5_000_000, startedAt: 0, completedAt: 1_000 });
        clock.set(60_000);
        monitor.start();

        clock.set(61_000);
        monitor.recordChunk({ bytes: 125_000, startedAt: 60_000, completedAt: 61_000 });
        expect(monitor.bytesPerSecond()).toBe(125_000);
    });

    test("keeps the rate finite when a chunk completes in the same clock tick as startup", () => {
        mockClock(0);
        const monitor = new BandwidthMonitor();
        monitor.start();
        monitor.recordChunk({ bytes: 125, startedAt: 0, completedAt: 0 });

        expect(monitor.bytesPerSecond()).toBe(125_000);
    });

    test("spreads a long chunk over its actual download interval and decays after completion", () => {
        const clock = mockClock(0);
        const monitor = new BandwidthMonitor();
        monitor.start();
        clock.set(20_000);
        monitor.recordChunk({ bytes: 10_000_000, startedAt: 0, completedAt: 20_000 });

        expect(monitor.bytesPerSecond()).toBe(500_000);
        clock.set(22_000);
        expect(monitor.bytesPerSecond()).toBe(300_000);
        clock.set(25_000);
        expect(monitor.bytesPerSecond()).toBe(0);
    });

    test("aggregates overlapping downloads without summing their elapsed time", () => {
        const clock = mockClock(0);
        const monitor = new BandwidthMonitor();
        monitor.start();
        clock.set(20_000);
        monitor.recordChunk({ bytes: 10_000_000, startedAt: 0, completedAt: 20_000 });
        monitor.recordChunk({ bytes: 5_000_000, startedAt: 15_000, completedAt: 20_000 });

        expect(monitor.bytesPerSecond()).toBe(1_500_000);
    });

    test("keeps decryption delays out of the transfer window", () => {
        const clock = mockClock(0);
        const monitor = new BandwidthMonitor();
        monitor.start();
        clock.set(10_000);
        monitor.recordChunk({ bytes: 1_000_000, startedAt: 0, completedAt: 1_000 });

        expect(monitor.bytesPerSecond()).toBe(0);
    });
});
