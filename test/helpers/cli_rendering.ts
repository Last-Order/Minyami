import { vi } from "vitest";

// Keep parsing real; Erii tests terminal rendering in its native ESM suite.
vi.mock("ink", () => ({ Box: "ink-box", Text: "ink-text", renderToString: () => "Help:" }));
