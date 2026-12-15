import { HLSSegment } from "@/core/source/hls/playlist/parser";
import { DownloadSourceHttpClient } from "@/core/source/types";
import { getAbortSignal } from "@/utils/abort";

const PROBE_BYTE_COUNT = 16 * 1024;

export async function probeSegmentPrefix(segment: HLSSegment, http: DownloadSourceHttpClient): Promise<Buffer> {
    const offset = segment.byteRange?.offset ?? 0;
    // Bound both bandwidth and parsing work, while never reading beyond an explicit segment byte range.
    const length = Math.min(segment.byteRange?.length ?? PROBE_BYTE_COUNT, PROBE_BYTE_COUNT);
    const response = await http.request<ArrayBuffer>(segment.url, {
        responseType: "arraybuffer",
        headers: {
            Range: `bytes=${offset}-${offset + length - 1}`,
            "Accept-Encoding": "identity",
        },
        signal: getAbortSignal(),
    });
    const body = Buffer.from(response.data);
    // A 206 body already starts at the requested offset. If the origin ignored Range and returned the full resource,
    // apply the absolute byte-range offset locally before enforcing the probe length.
    const rangedBody = response.status === 206 || offset === 0 ? body : body.subarray(offset);
    return rangedBody.subarray(0, length);
}
