import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CONFIG_DIR_NAME = ".minyami";
const CONFIG_FILENAMES = [".minyamirc", ".minyamirc.json", "minyami.config.json"] as const;

export function readConfigFile(): Record<string, unknown> {
    const configDirectory = path.resolve(os.homedir(), CONFIG_DIR_NAME);
    try {
        if (!fs.existsSync(configDirectory)) {
            fs.mkdirSync(configDirectory);
        }
    } catch {
        // Configuration is optional even when its directory cannot be accessed or created.
        return {};
    }

    for (const filename of CONFIG_FILENAMES) {
        const configFilePath = path.resolve(configDirectory, filename);
        if (!fs.existsSync(configFilePath)) {
            continue;
        }
        try {
            const parsed: unknown = JSON.parse(fs.readFileSync(configFilePath).toString());
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch {
            // Unreadable or malformed candidates behave like missing files; later defaults may still be usable.
        }
    }
    return {};
}
